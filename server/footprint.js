/**
 * Public-data footprint / proxy detectors for market forces that are NOT
 * directly visible on standard candlestick charts or indicators.
 *
 * IMPORTANT HONESTY NOTE:
 * No public tool can directly see private OTC/RFQ desks, exact hidden iceberg
 * order sizes, exchange internal market-maker inventory, or non-public insider
 * information. Every function in this module strictly measures PUBLIC Bybit V5
 * market data and labels outputs as proxies/estimates — never as hidden facts.
 */

export const FOOTPRINT_DISCLAIMERS = {
  otc: 'Proxy only — private OTC/RFQ desks are invisible. Tracks public Block (BT) & hidden-book RPI trade flags, taker CVD, and perp-vs-spot/index basis.',
  iceberg: 'Proxy only — true iceberg reserve sizes are hidden. Tracks resting L2 walls that hold/reload vs. vanish (spoof/pull) plus OHLCV effort-vs-result absorption.',
  liquidation: 'Estimate only — internal MM inventory & exact account margin tiers are private. Combines live public liquidations with OI/volume-weighted leverage band estimates.',
  news: 'Public only — zero insider data. Tracks statistical market anomalies (volume/OI/funding/basis bursts) alongside official Bybit public announcements.'
};

/**
 * Compute perp-to-index and perp-to-spot basis in basis points (bps).
 */
export function computeSpotPerpBasis(perpTicker, spotTicker) {
  const perpLast = Number(perpTicker?.lastPrice || 0);
  const mark = Number(perpTicker?.markPrice || perpLast);
  const index = Number(perpTicker?.indexPrice || 0);
  const spotLast = Number(spotTicker?.lastPrice || 0);

  const markIndexBps = index > 0 && mark > 0 ? ((mark - index) / index) * 10000 : null;
  const perpSpotBps = spotLast > 0 && perpLast > 0 ? ((perpLast - spotLast) / spotLast) * 10000 : null;
  const refBps = perpSpotBps ?? markIndexBps ?? 0;

  let regime = 'BALANCED';
  if (refBps >= 12) regime = 'PERP_OVERHEATED';
  else if (refBps <= -12) regime = 'PANIC_DISCOUNT';
  else if (perpSpotBps !== null && perpSpotBps <= -5 && (perpTicker?.price24hPcnt || 0) > 0) regime = 'SPOT_LEADING_UP';
  else if (perpSpotBps !== null && perpSpotBps >= 5 && (perpTicker?.price24hPcnt || 0) < 0) regime = 'PERP_CHASING_DIP';

  return {
    perpLast: perpLast || null,
    markPrice: mark || null,
    indexPrice: index || null,
    spotLast: spotLast || null,
    markIndexBps: markIndexBps === null ? null : Number(markIndexBps.toFixed(2)),
    perpSpotBps: perpSpotBps === null ? null : Number(perpSpotBps.toFixed(2)),
    regime
  };
}

/**
 * Compute OI % deltas for 1h, 4h, and 24h from Bybit /v5/market/open-interest (1h interval).
 * Expects array sorted ascending by timestamp: [{ t, oi }].
 */
export function computeOIDeltas(oiSeries) {
  if (!Array.isArray(oiSeries) || oiSeries.length < 2) {
    return { oiChg1h: null, oiChg4h: null, oiChg24h: null, latestOI: oiSeries?.[0]?.oi ?? null };
  }
  const last = oiSeries[oiSeries.length - 1];
  const latest = Number(last.oi);
  if (!Number.isFinite(latest) || latest <= 0) {
    return { oiChg1h: null, oiChg4h: null, oiChg24h: null, latestOI: null };
  }
  const pctAt = hoursBack => {
    const targetTs = last.t - hoursBack * 3600 * 1000;
    let best = null;
    let bestDiff = Infinity;
    for (let i = oiSeries.length - 2; i >= 0; i--) {
      const diff = Math.abs(oiSeries[i].t - targetTs);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = oiSeries[i];
      }
    }
    if (!best || bestDiff > Math.max(2, hoursBack * 0.45) * 3600 * 1000) return null;
    const prev = Number(best.oi);
    if (!Number.isFinite(prev) || prev <= 0) return null;
    return Number((((latest - prev) / prev) * 100).toFixed(2));
  };

  return {
    oiChg1h: pctAt(1),
    oiChg4h: pctAt(4),
    oiChg24h: pctAt(24),
    latestOI: latest
  };
}

/**
 * Rolling L2 Order Book Wall, Imbalance, Reload (iceberg proxy) & Pull (spoof proxy) tracker.
 */
export function createOrderbookTracker({ wallMult = 3.0, maxEvents = 40 } = {}) {
  const prevBySymbol = new Map();
  const eventsBySymbol = new Map();
  const latestBySymbol = new Map();

  function median(vals) {
    if (!vals.length) return 0;
    const sorted = [...vals].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function bandImbalance(bids, asks, mid, pct) {
    const lo = mid * (1 - pct / 100);
    const hi = mid * (1 + pct / 100);
    let bidUsd = 0;
    let askUsd = 0;
    for (const [p, q] of bids) if (p >= lo) bidUsd += p * q;
    for (const [p, q] of asks) if (p <= hi) askUsd += p * q;
    const total = bidUsd + askUsd;
    return {
      bidUsd: Number(bidUsd.toFixed(0)),
      askUsd: Number(askUsd.toFixed(0)),
      ratio: total > 0 ? Number(((bidUsd - askUsd) / total).toFixed(3)) : 0
    };
  }

  function update(symbol, rawBook, tradedVolumeAtPrice = null) {
    const bids = (rawBook?.b || []).map(([p, q]) => [Number(p), Number(q)]).filter(([p, q]) => p > 0 && q > 0);
    const asks = (rawBook?.a || []).map(([p, q]) => [Number(p), Number(q)]).filter(([p, q]) => p > 0 && q > 0);
    if (!bids.length || !asks.length) return latestBySymbol.get(symbol) || null;

    const bestBid = bids[0][0];
    const bestAsk = asks[0][0];
    const mid = (bestBid + bestAsk) / 2;
    const spreadBps = mid > 0 ? Number((((bestAsk - bestBid) / mid) * 10000).toFixed(2)) : 0;
    const ts = Number(rawBook.ts || Date.now());

    const sizes = [...bids, ...asks].map(([p, q]) => p * q);
    const medUsd = median(sizes);
    const wallCutoff = Math.max(medUsd * wallMult, 25000);

    const walls = [];
    const bidMap = new Map();
    const askMap = new Map();

    for (const [p, q] of bids) {
      const usd = p * q;
      bidMap.set(p, usd);
      if (usd >= wallCutoff) {
        walls.push({
          side: 'BID',
          price: p,
          qty: q,
          usd: Math.round(usd),
          mult: medUsd > 0 ? Number((usd / medUsd).toFixed(1)) : 0,
          distPct: Number((((p - mid) / mid) * 100).toFixed(2))
        });
      }
    }
    for (const [p, q] of asks) {
      const usd = p * q;
      askMap.set(p, usd);
      if (usd >= wallCutoff) {
        walls.push({
          side: 'ASK',
          price: p,
          qty: q,
          usd: Math.round(usd),
          mult: medUsd > 0 ? Number((usd / medUsd).toFixed(1)) : 0,
          distPct: Number((((p - mid) / mid) * 100).toFixed(2))
        });
      }
    }

    walls.sort((a, b) => b.usd - a.usd);
    const topWalls = walls.slice(0, 8);

    const prev = prevBySymbol.get(symbol);
    let events = eventsBySymbol.get(symbol) || [];
    const newEvents = [];

    if (prev && Array.isArray(prev.walls)) {
      const tradedFn = typeof tradedVolumeAtPrice === 'function' ? tradedVolumeAtPrice : () => 0;
      for (const pw of prev.walls) {
        const curMap = pw.side === 'BID' ? bidMap : askMap;
        const curUsd = curMap.get(pw.price) || 0;
        const executedUsd = Math.max(0, Number(tradedFn(pw.price, pw.side) || 0));

        // Wall held or replenished even while volume traded into that level -> iceberg reload proxy
        if (executedUsd >= pw.usd * 0.25 && curUsd >= pw.usd * 0.75) {
          newEvents.push({
            t: ts,
            kind: pw.side === 'BID' ? 'RELOAD_BID' : 'RELOAD_ASK',
            side: pw.side,
            price: pw.price,
            prevUsd: pw.usd,
            curUsd: Math.round(curUsd),
            executedUsd: Math.round(executedUsd),
            note: 'Held/reloaded under aggressive flow'
          });
        } else if (curUsd <= pw.usd * 0.25 && executedUsd < pw.usd * 0.2) {
          // Large resting wall disappeared without getting filled -> pull / spoof proxy
          const nearMid = Math.abs(pw.distPct) <= 1.2;
          if (nearMid) {
            newEvents.push({
              t: ts,
              kind: pw.side === 'BID' ? 'PULL_BID' : 'PULL_ASK',
              side: pw.side,
              price: pw.price,
              prevUsd: pw.usd,
              curUsd: Math.round(curUsd),
              executedUsd: Math.round(executedUsd),
              note: 'Pulled near mid with minimal fill'
            });
          }
        }
      }
    }

    if (newEvents.length) {
      events = [...newEvents, ...events].slice(0, maxEvents);
      eventsBySymbol.set(symbol, events);
    }

    const snap = {
      ts,
      mid,
      spreadBps,
      medianLevelUsd: Math.round(medUsd),
      imbalance05: bandImbalance(bids, asks, mid, 0.5),
      imbalance10: bandImbalance(bids, asks, mid, 1.0),
      walls: topWalls,
      events
    };
    prevBySymbol.set(symbol, snap);
    latestBySymbol.set(symbol, snap);
    return snap;
  }

  function get(symbol) {
    return latestBySymbol.get(symbol) || null;
  }

  return { update, get };
}

/**
 * Rolling publicTrade flow tracker:
 * - Real-time taker CVD (5m, 1h)
 * - Official Bybit BT (block trade) flag prints
 * - Official Bybit RPI (hidden non-API Retail Price Improvement) flag prints
 * - Whale / large print tape
 * - Price-bucket traded volume lookup for orderbook reload detection
 */
export function createTradeFlowTracker({
  windowMs = 3600 * 1000,
  maxEvents = 60,
  defaultLargeUsd = 75000
} = {}) {
  const bucketsBySymbol = new Map(); // symbol -> minute buckets Map(minTs -> stats)
  const priceVolBySymbol = new Map(); // symbol -> Map(roundedPrice -> { usd, ts })
  const printsBySymbol = new Map();   // symbol -> recent notable prints (BT / RPI / large)

  function largeThreshold(symbol) {
    if (symbol.startsWith('BTC')) return 250000;
    if (symbol.startsWith('ETH')) return 150000;
    if (symbol.startsWith('SOL') || symbol.startsWith('BNB')) return 75000;
    return defaultLargeUsd;
  }

  function ingest(symbol, trades) {
    if (!Array.isArray(trades) || !trades.length) return;
    let buckets = bucketsBySymbol.get(symbol);
    if (!buckets) { buckets = new Map(); bucketsBySymbol.set(symbol, buckets); }
    let pVol = priceVolBySymbol.get(symbol);
    if (!pVol) { pVol = new Map(); priceVolBySymbol.set(symbol, pVol); }
    let prints = printsBySymbol.get(symbol);
    if (!prints) { prints = []; printsBySymbol.set(symbol, prints); }

    const threshold = largeThreshold(symbol);
    const now = Date.now();

    for (const tr of trades) {
      const ts = Number(tr.T || now);
      const price = Number(tr.p || 0);
      const qty = Number(tr.v || 0);
      if (price <= 0 || qty <= 0) continue;
      const usd = price * qty;
      const side = tr.S === 'Buy' ? 'Buy' : 'Sell';
      const isBlock = Boolean(tr.BT);
      const isRPI = Boolean(tr.RPI);

      const minKey = Math.floor(ts / 60000) * 60000;
      let b = buckets.get(minKey);
      if (!b) {
        b = { t: minKey, buyUsd: 0, sellUsd: 0, blockUsd: 0, rpiUsd: 0, largeUsd: 0, trades: 0 };
        buckets.set(minKey, b);
      }
      b.trades += 1;
      if (side === 'Buy') b.buyUsd += usd;
      else b.sellUsd += usd;
      if (isBlock) b.blockUsd += usd;
      if (isRPI) b.rpiUsd += usd;
      if (usd >= threshold) b.largeUsd += usd;

      // Track recent traded USD at exact price for reload detection
      const prevPV = pVol.get(price);
      if (!prevPV || now - prevPV.ts > 30000) {
        pVol.set(price, { usd, ts });
      } else {
        prevPV.usd += usd;
        prevPV.ts = ts;
      }

      if (isBlock || isRPI || usd >= threshold) {
        prints.unshift({
          t: ts,
          side,
          price,
          qty,
          usd: Math.round(usd),
          isBlock,
          isRPI,
          kind: isBlock ? 'BLOCK' : isRPI ? 'RPI' : 'LARGE'
        });
      }
    }

    // Prune stale data
    const cutoff = now - windowMs;
    for (const k of buckets.keys()) {
      if (k < cutoff) buckets.delete(k);
    }
    if (pVol.size > 400) {
      const pvCut = now - 35000;
      for (const [k, v] of pVol.entries()) {
        if (v.ts < pvCut) pVol.delete(k);
      }
    }
    if (prints.length > maxEvents) prints.length = maxEvents;
  }

  function consumeVolumeAtPrice(symbol, price, windowLookbackMs = 20000) {
    const pVol = priceVolBySymbol.get(symbol);
    if (!pVol) return 0;
    const now = Date.now();
    let total = 0;
    // Match exact price or within 0.01% tick cluster
    const tol = price * 0.0001;
    for (const [p, v] of pVol.entries()) {
      if (now - v.ts <= windowLookbackMs && Math.abs(p - price) <= tol) {
        total += v.usd;
      }
    }
    return total;
  }

  function summarize(symbol) {
    const buckets = bucketsBySymbol.get(symbol);
    const prints = printsBySymbol.get(symbol) || [];
    const now = Date.now();
    const cut5m = now - 5 * 60 * 1000;
    const cut1h = now - 3600 * 1000;

    let buy5m = 0, sell5m = 0, buy1h = 0, sell1h = 0;
    let block1h = 0, rpi1h = 0, large1h = 0, count1h = 0;

    if (buckets) {
      for (const b of buckets.values()) {
        if (b.t >= cut1h) {
          buy1h += b.buyUsd;
          sell1h += b.sellUsd;
          block1h += b.blockUsd;
          rpi1h += b.rpiUsd;
          large1h += b.largeUsd;
          count1h += b.trades;
        }
        if (b.t >= cut5m) {
          buy5m += b.buyUsd;
          sell5m += b.sellUsd;
        }
      }
    }

    const total1h = buy1h + sell1h;
    return {
      cvd5m: Math.round(buy5m - sell5m),
      cvd1h: Math.round(buy1h - sell1h),
      buyUsd1h: Math.round(buy1h),
      sellUsd1h: Math.round(sell1h),
      buyPct1h: total1h > 0 ? Number(((buy1h / total1h) * 100).toFixed(1)) : 50,
      blockVol1h: Math.round(block1h),
      rpiVol1h: Math.round(rpi1h),
      largeVol1h: Math.round(large1h),
      tradeCount1h: count1h,
      largeThresholdUsd: largeThreshold(symbol),
      recentPrints: prints.slice(0, 25)
    };
  }

  return { ingest, consumeVolumeAtPrice, summarize };
}

/**
 * Rolling Bybit allLiquidation.{symbol} stream tracker.
 * Per official Bybit V5 docs:
 *   S === 'Buy'  -> a LONG position was liquidated
 *   S === 'Sell' -> a SHORT position was liquidated
 */
export function createLiquidationTracker({ windowMs = 3600 * 1000, maxEvents = 50 } = {}) {
  const eventsBySymbol = new Map();

  function ingest(symbol, items) {
    if (!Array.isArray(items) || !items.length) return;
    let list = eventsBySymbol.get(symbol);
    if (!list) { list = []; eventsBySymbol.set(symbol, list); }

    for (const item of items) {
      const ts = Number(item.T || Date.now());
      const price = Number(item.p || 0);
      const qty = Number(item.v || 0);
      if (price <= 0 || qty <= 0) continue;
      // Verified against Bybit V5 docs: S='Buy' means LONG liquidated, S='Sell' means SHORT liquidated
      const liqSide = item.S === 'Buy' ? 'LONG' : 'SHORT';
      list.unshift({
        t: ts,
        symbol,
        liqSide,
        rawSide: item.S,
        price,
        qty,
        usd: Math.round(price * qty)
      });
    }

    const cutoff = Date.now() - windowMs;
    const pruned = list.filter(e => e.t >= cutoff).slice(0, maxEvents);
    eventsBySymbol.set(symbol, pruned);
  }

  function summarize(symbol) {
    const list = eventsBySymbol.get(symbol) || [];
    const now = Date.now();
    const cut5m = now - 5 * 60 * 1000;
    const cut1h = now - 3600 * 1000;

    let longLiq5m = 0, shortLiq5m = 0;
    let longLiq1h = 0, shortLiq1h = 0;
    for (const e of list) {
      if (e.t >= cut1h) {
        if (e.liqSide === 'LONG') longLiq1h += e.usd;
        else shortLiq1h += e.usd;
      }
      if (e.t >= cut5m) {
        if (e.liqSide === 'LONG') longLiq5m += e.usd;
        else shortLiq5m += e.usd;
      }
    }

    const total5m = longLiq5m + shortLiq5m;
    const dominant = total5m < 20000
      ? 'QUIET'
      : longLiq5m > shortLiq5m * 1.4
        ? 'LONG_FLUSH'
        : shortLiq5m > longLiq5m * 1.4
          ? 'SHORT_SQUEEZE'
          : 'TWO_WAY';

    return {
      longLiq5m,
      shortLiq5m,
      longLiq1h,
      shortLiq1h,
      total1h: longLiq1h + shortLiq1h,
      dominant,
      recent: list.slice(0, 20)
    };
  }

  return { ingest, summarize };
}

/**
 * Estimate potential liquidation cluster zones from recent 1h candles, OI value,
 * and Long/Short account ratio.
 * Clearly labeled as ESTIMATE — private account leverage/margin is not public.
 */
export function estimateLiquidationClusters(bars1h, {
  currentPrice = 0,
  oiValueUsd = 0,
  buyRatio = 0.5,
  leverages = [10, 25, 50, 100]
} = {}) {
  const refPrice = currentPrice > 0 ? currentPrice : (bars1h?.[bars1h.length - 1]?.c || 0);
  if (!refPrice || !Array.isArray(bars1h) || bars1h.length < 10) {
    return { refPrice: refPrice || null, estimated: true, zones: [], nearestLongLiq: null, nearestShortLiq: null };
  }

  const recent = bars1h.slice(-48);
  const totalVol = recent.reduce((s, b) => s + Math.max(0, b.v || 0), 0) || 1;
  const effOI = oiValueUsd > 0 ? oiValueUsd : totalVol * refPrice;
  const longShare = Math.min(0.85, Math.max(0.15, Number.isFinite(buyRatio) ? buyRatio : 0.5));
  const shortShare = 1 - longShare;

  // Higher leverage weight drops off at extreme 100x
  const levWeights = { 10: 0.36, 25: 0.30, 50: 0.22, 100: 0.12 };
  const mmr = 0.005; // approximate maintenance margin rate (0.5%)

  // Bucket into 0.5% price bins within ±12% of current price
  const binPct = 0.005;
  const bins = new Map();

  for (const b of recent) {
    const entry = (b.h + b.l + b.c) / 3;
    const w = Math.max(0, b.v || 0) / totalVol;
    if (w <= 0) continue;

    for (const lev of leverages) {
      const lw = levWeights[lev] || (1 / leverages.length);
      const longLiq = entry * (1 - 1 / lev + mmr);
      const shortLiq = entry * (1 + 1 / lev - mmr);

      if (longLiq < refPrice && longLiq >= refPrice * 0.86) {
        const key = Math.round(((longLiq - refPrice) / refPrice) / binPct);
        const cur = bins.get(key) || { side: 'LONG_LIQ', pct: key * binPct * 100, price: refPrice * (1 + key * binPct), estUsd: 0, dominantLev: lev };
        cur.estUsd += effOI * longShare * w * lw;
        if (lev < cur.dominantLev) cur.dominantLev = lev;
        bins.set(key, cur);
      }
      if (shortLiq > refPrice && shortLiq <= refPrice * 1.14) {
        const key = Math.round(((shortLiq - refPrice) / refPrice) / binPct);
        const cur = bins.get(key) || { side: 'SHORT_LIQ', pct: key * binPct * 100, price: refPrice * (1 + key * binPct), estUsd: 0, dominantLev: lev };
        cur.estUsd += effOI * shortShare * w * lw;
        if (lev < cur.dominantLev) cur.dominantLev = lev;
        bins.set(key, cur);
      }
    }
  }

  const zones = [...bins.values()]
    .map(z => ({
      side: z.side,
      price: Number(z.price.toFixed(refPrice >= 100 ? 1 : refPrice >= 1 ? 4 : 6)),
      pct: Number(z.pct.toFixed(2)),
      estUsd: Math.round(z.estUsd),
      dominantLev: `${z.dominantLev}x`
    }))
    .filter(z => z.estUsd > 0)
    .sort((a, b) => b.estUsd - a.estUsd);

  const topShort = zones.filter(z => z.side === 'SHORT_LIQ').sort((a, b) => b.estUsd - a.estUsd).slice(0, 4);
  const topLong = zones.filter(z => z.side === 'LONG_LIQ').sort((a, b) => b.estUsd - a.estUsd).slice(0, 4);
  const combined = [...topShort, ...topLong].sort((a, b) => b.price - a.price);
  const maxUsd = combined.reduce((m, z) => Math.max(m, z.estUsd), 1);

  return {
    refPrice,
    estimated: true,
    longSharePct: Number((longShare * 100).toFixed(1)),
    shortSharePct: Number((shortShare * 100).toFixed(1)),
    zones: combined.map(z => ({ ...z, intensity: Number((z.estUsd / maxUsd).toFixed(2)) })),
    nearestLongLiq: topLong[0] || null,
    nearestShortLiq: topShort[0] || null
  };
}

/**
 * Statistical "Quiet Anomaly" score (0-100) — public proxy for unusual pre-news
 * positioning, liquidity shock, or squeeze buildup. ZERO insider data.
 */
export function computeAnomalyScore({
  volRatio = 1,
  rangeRatio = 1,
  oiChg1h = null,
  oiChg4h = null,
  fundingRate = 0,
  basisBps = 0,
  buyRatio = 0.5,
  absorbState = null,
  liqTotal1h = 0,
  oiValueUsd = 0,
  blockVol1h = 0
} = {}) {
  const drivers = [];
  let score = 0;

  if (Number.isFinite(volRatio) && volRatio >= 1.5) {
    const pts = Math.min(28, (volRatio - 1.2) * 14);
    score += pts;
    drivers.push(`Vol ${volRatio.toFixed(1)}×`);
  }
  const oiRef = Number.isFinite(oiChg1h) && Math.abs(oiChg1h) >= 1.2 ? oiChg1h : oiChg4h;
  if (Number.isFinite(oiRef) && Math.abs(oiRef) >= 1.5) {
    const pts = Math.min(26, Math.abs(oiRef) * 4.5);
    score += pts;
    drivers.push(`OI ${oiRef >= 0 ? '+' : ''}${oiRef.toFixed(1)}%`);
  }
  if (Number.isFinite(fundingRate) && Math.abs(fundingRate) >= 0.0003) {
    const pts = Math.min(18, (Math.abs(fundingRate) / 0.001) * 18);
    score += pts;
    drivers.push(`Fund ${(fundingRate * 100).toFixed(3)}%`);
  }
  if (Number.isFinite(basisBps) && Math.abs(basisBps) >= 8) {
    const pts = Math.min(14, (Math.abs(basisBps) / 25) * 14);
    score += pts;
    drivers.push(`Basis ${basisBps >= 0 ? '+' : ''}${basisBps.toFixed(0)}bp`);
  }
  if (Number.isFinite(buyRatio) && Math.abs(buyRatio - 0.5) >= 0.12) {
    const pts = Math.min(14, (Math.abs(buyRatio - 0.5) / 0.25) * 14);
    score += pts;
    drivers.push(`L/S ${(buyRatio * 100).toFixed(0)}/${((1 - buyRatio) * 100).toFixed(0)}`);
  }
  if (absorbState && absorbState !== 'EXPANSION') {
    score += 12;
    drivers.push(absorbState === 'COIL' ? 'Coil' : 'Hidden Wall');
  }
  if (oiValueUsd > 0 && liqTotal1h / oiValueUsd >= 0.002) {
    score += 12;
    drivers.push('Liq Burst');
  }
  if (blockVol1h > 0) {
    score += 8;
    drivers.push('Block Print');
  }

  const finalScore = Math.min(100, Math.round(score));
  let label = 'NORMAL';
  if (finalScore >= 70 && volRatio >= 1.5 && (rangeRatio ?? 1) <= 0.95) label = 'QUIET_ACCUM';
  else if (finalScore >= 70) label = 'HIGH_ANOMALY';
  else if (finalScore >= 45 && Number.isFinite(oiRef) && oiRef >= 2.0) label = 'OI_SURGE';
  else if (finalScore >= 45) label = 'ELEVATED';

  return { score: finalScore, label, drivers: drivers.slice(0, 4) };
}

/**
 * Tag official Bybit announcements for quick catalyst/risk scanning.
 */
export function classifyAnnouncement(item) {
  const title = String(item?.title || '');
  const desc = String(item?.description || '');
  const text = `${title} ${desc}`.toLowerCase();
  const typeKey = item?.type?.key || '';

  let tag = 'NOTICE';
  let severity = 'info';
  if (/delist|sunset|terminat|remove.*pair|suspend.*withdraw|security|incident|hack|exploit/.test(text) || typeKey === 'delistings') {
    tag = /delist|sunset|terminat/.test(text) || typeKey === 'delistings' ? 'DELIST' : 'RISK';
    severity = 'high';
  } else if (/new listing|will list|list .*perpetual|launch.*usdt/.test(text) || typeKey === 'new_crypto') {
    tag = 'LISTING';
    severity = 'warn';
  } else if (/maintenance|upgrade|risk limit|leverage|margin|tick size|funding/.test(text)) {
    tag = 'PARAM';
    severity = 'warn';
  }

  return {
    title,
    description: desc.slice(0, 180),
    url: item?.url || '',
    type: item?.type?.title || typeKey || 'Announcement',
    tags: Array.isArray(item?.tags) ? item.tags.slice(0, 3) : [],
    ts: Number(item?.publishTime || item?.dateTimestamp || Date.now()),
    catalystTag: tag,
    severity
  };
}

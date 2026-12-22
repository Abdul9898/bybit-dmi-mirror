/**
 * Strict DMI Mirror Engine (+DI / -DI ONLY — ZERO ADX).
 *
 * Uses Wilder's smoothing for TR, +DM, and -DM, producing:
 * - plusDI:  100 * (smoothed +DM / smoothed TR)
 * - minusDI: 100 * (smoothed -DM / smoothed TR)
 * - spread:  plusDI - minusDI (mirror balance around 0)
 * - flip:    +1 on bullish crossover, -1 on bearish crossover
 * - mirrorSync: 1 when +DI and -DI move in opposite directions
 */

export const HOUR_MS = 3600 * 1000;
const WEEK_OFFSET = 3 * 24 * HOUR_MS; // align 1w buckets to Monday 00:00 UTC

/** Complete ordered timeframe ladder strictly from 1h upward. */
export const TIMEFRAMES = [
  { key: '1h',  hours: 1,   bybitInterval: '60',  source: 'native' },
  { key: '2h',  hours: 2,   bybitInterval: '120', source: 'native' },
  { key: '4h',  hours: 4,   bybitInterval: '240', source: 'native' },
  { key: '6h',  hours: 6,   bybitInterval: '360', source: 'native' },
  { key: '8h',  hours: 8,   bybitInterval: null,  source: 'derived', parent: '4h' },
  { key: '12h', hours: 12,  bybitInterval: '720', source: 'native' },
  { key: '1d',  hours: 24,  bybitInterval: 'D',   source: 'native' },
  { key: '3d',  hours: 72,  bybitInterval: null,  source: 'derived', parent: '1d' },
  { key: '1w',  hours: 168, bybitInterval: 'W',   source: 'native' }
];

export const NATIVE_TIMEFRAMES = TIMEFRAMES.filter(tf => tf.source === 'native');

export function bucketStart(ts, hours) {
  const bucketMs = hours * HOUR_MS;
  if (hours === 168) {
    return Math.floor((ts + WEEK_OFFSET) / bucketMs) * bucketMs - WEEK_OFFSET;
  }
  return Math.floor(ts / bucketMs) * bucketMs;
}

/**
 * Resample lower-timeframe OHLCV bars (sorted ascending by `t`) into UTC buckets.
 * Used to derive Bybit's missing `8h` (from `4h`) and `3d` (from `1d`) timeframes.
 */
export function resampleOHLCV(bars, targetHours, maxBars = 300) {
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const out = [];
  let cur = null;

  for (const b of bars) {
    const bt = bucketStart(b.t, targetHours);
    if (!cur || cur.t !== bt) {
      if (cur) out.push(cur);
      cur = {
        t: bt,
        o: b.o,
        h: b.h,
        l: b.l,
        c: b.c,
        v: b.v,
        turnover: b.turnover || 0,
        confirm: !!b.confirm
      };
    } else {
      if (b.h > cur.h) cur.h = b.h;
      if (b.l < cur.l) cur.l = b.l;
      cur.c = b.c;
      cur.v += b.v;
      cur.turnover += b.turnover || 0;
      cur.confirm = !!b.confirm;
    }
  }
  if (cur) out.push(cur);
  return out.length > maxBars ? out.slice(-maxBars) : out;
}

/**
 * Calculate Wilder's DMI (+DI / -DI only, zero ADX) and flip/mirror signals.
 */
export function computeDMIMirror(bars, { len = 14, threshold = 0, rule = 'cross' } = {}) {
  const n = bars.length;
  const plusDI = new Array(n).fill(null);
  const minusDI = new Array(n).fill(null);
  const spread = new Array(n).fill(null);
  const signal = new Array(n).fill(0);      // 1 = LONG, -1 = SHORT, 0 = NEUTRAL
  const flip = new Array(n).fill(0);        // 1 = bull flip, -1 = bear flip
  const mirrorSync = new Array(n).fill(false);

  const emptySummary = {
    lastDir: 0,
    lastPlus: 0,
    lastMinus: 0,
    lastSpread: 0,
    plusSlope: 0,
    minusSlope: 0,
    lastFlipIdx: -1,
    lastFlipDir: 0,
    barsSinceFlip: 999,
    isMirrorSync: false,
    expanding: false,
    lastConfirmed: false,
    flips: []
  };

  if (n <= len) {
    return { plusDI, minusDI, spread, signal, flip, mirrorSync, ...emptySummary };
  }

  let smTR = 0;
  let smPDM = 0;
  let smMDM = 0;

  for (let i = 1; i < n; i++) {
    const h = bars[i].h;
    const l = bars[i].l;
    const prevH = bars[i - 1].h;
    const prevL = bars[i - 1].l;
    const prevC = bars[i - 1].c;

    const tr = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
    const upMove = h - prevH;
    const downMove = prevL - l;
    const pdm = upMove > downMove && upMove > 0 ? upMove : 0;
    const mdm = downMove > upMove && downMove > 0 ? downMove : 0;

    if (i <= len) {
      smTR += tr;
      smPDM += pdm;
      smMDM += mdm;
      if (i === len) {
        const p = smTR > 0 ? (100 * smPDM) / smTR : 0;
        const m = smTR > 0 ? (100 * smMDM) / smTR : 0;
        plusDI[i] = p;
        minusDI[i] = m;
        spread[i] = p - m;
      }
    } else {
      smTR = smTR - smTR / len + tr;
      smPDM = smPDM - smPDM / len + pdm;
      smMDM = smMDM - smMDM / len + mdm;
      const p = smTR > 0 ? (100 * smPDM) / smTR : 0;
      const m = smTR > 0 ? (100 * smMDM) / smTR : 0;
      plusDI[i] = p;
      minusDI[i] = m;
      spread[i] = p - m;
    }
  }

  const flips = [];
  let lastFlipIdx = -1;
  let lastFlipDir = 0;

  for (let i = len; i < n; i++) {
    const sp = spread[i];
    if (sp > threshold) signal[i] = 1;
    else if (sp < -threshold) signal[i] = -1;
    else signal[i] = 0;

    if (i > len) {
      const dp = plusDI[i] - plusDI[i - 1];
      const dm = minusDI[i] - minusDI[i - 1];
      const opposite = (dp > 0 && dm < 0) || (dp < 0 && dm > 0);
      mirrorSync[i] = opposite;

      const prevSp = spread[i - 1];
      const bullCross = prevSp <= threshold && sp > threshold;
      const bearCross = prevSp >= -threshold && sp < -threshold;

      const okBull = bullCross && (rule === 'cross' || (dp > 0 && dm < 0));
      const okBear = bearCross && (rule === 'cross' || (dm > 0 && dp < 0));

      if (okBull) {
        flip[i] = 1;
        lastFlipIdx = i;
        lastFlipDir = 1;
        flips.push({
          idx: i,
          t: bars[i].t,
          dir: 'LONG',
          plus: plusDI[i],
          minus: minusDI[i],
          spread: sp,
          price: bars[i].c,
          mirrorSync: opposite,
          confirm: !!bars[i].confirm
        });
      } else if (okBear) {
        flip[i] = -1;
        lastFlipIdx = i;
        lastFlipDir = -1;
        flips.push({
          idx: i,
          t: bars[i].t,
          dir: 'SHORT',
          plus: plusDI[i],
          minus: minusDI[i],
          spread: sp,
          price: bars[i].c,
          mirrorSync: opposite,
          confirm: !!bars[i].confirm
        });
      }
    }
  }

  const last = n - 1;
  const prev = Math.max(len, last - 1);

  return {
    plusDI,
    minusDI,
    spread,
    signal,
    flip,
    mirrorSync,
    lastDir: signal[last],
    lastPlus: plusDI[last] ?? 0,
    lastMinus: minusDI[last] ?? 0,
    lastSpread: spread[last] ?? 0,
    plusSlope: (plusDI[last] ?? 0) - (plusDI[prev] ?? 0),
    minusSlope: (minusDI[last] ?? 0) - (minusDI[prev] ?? 0),
    lastFlipIdx,
    lastFlipDir,
    barsSinceFlip: lastFlipIdx >= 0 ? last - lastFlipIdx : 999,
    isMirrorSync: mirrorSync[last],
    expanding: Math.abs(spread[last] ?? 0) > Math.abs(spread[prev] ?? 0),
    lastConfirmed: !!bars[last].confirm,
    flips
  };
}

/**
 * Compute alignment summary across all 9 timeframes (1h -> 1w).
 */
export function computeAlignment(tfSummaries) {
  let bullCount = 0;
  let bearCount = 0;
  let freshFlips = 0;
  let mirrorCount = 0;

  for (const tf of TIMEFRAMES) {
    const d = tfSummaries[tf.key];
    if (!d) continue;
    if (d.lastDir === 1) bullCount++;
    else if (d.lastDir === -1) bearCount++;
    if (d.barsSinceFlip <= 2) freshFlips++;
    if (d.isMirrorSync) mirrorCount++;
  }

  return {
    bullCount,
    bearCount,
    freshFlips,
    mirrorCount,
    bias: bullCount > bearCount ? 'LONG' : bearCount > bullCount ? 'SHORT' : 'MIXED',
    score: Math.max(bullCount, bearCount)
  };
}

/**
 * Effort-vs-Result Absorption / Hidden Wall Detector.
 *
 * Flags candles where volume spikes sharply while price displacement stays tight
 * or closes rejected (absorption by passive limit / iceberg walls).
 * Uses ONLY candle OHLCV + DMI spread (zero ADX).
 */
export function computeAbsorption(bars, spread = [], { lookback = 20, volMult = 1.65 } = {}) {
  const n = bars.length;
  const volRatio = new Array(n).fill(null);
  const rangeRatio = new Array(n).fill(null);
  const effortResult = new Array(n).fill(null);
  const state = new Array(n).fill(null); // 'ABSORB_BUY' | 'ABSORB_SELL' | 'COIL' | 'EXPANSION' | null
  const events = [];

  for (let i = lookback; i < n; i++) {
    let sumVol = 0;
    let sumRange = 0;
    for (let j = i - lookback; j < i; j++) {
      sumVol += bars[j].v;
      const rc = bars[j].c > 0 ? (bars[j].h - bars[j].l) / bars[j].c : 0;
      sumRange += rc;
    }
    const avgVol = sumVol / lookback;
    const avgRange = sumRange / lookback;

    const b = bars[i];
    const rng = Math.max(0, b.h - b.l);
    const rngPct = b.c > 0 ? rng / b.c : 0;
    const vr = avgVol > 0 ? b.v / avgVol : 1;
    const rr = avgRange > 0 ? rngPct / avgRange : 1;
    const bodyRatio = rng > 0 ? Math.abs(b.c - b.o) / rng : 0;
    const closePos = rng > 0 ? (b.c - b.l) / rng : 0.5;
    const er = vr / Math.max(rr, 0.25);

    volRatio[i] = vr;
    rangeRatio[i] = rr;
    effortResult[i] = er;

    const spAbs = spread[i] != null ? Math.abs(spread[i]) : 99;
    let kind = null;

    if (vr >= volMult) {
      if (rr <= 0.95 || bodyRatio <= 0.38) {
        if (closePos <= 0.42) kind = 'ABSORB_BUY';      // sellers absorbing aggressive buyers
        else if (closePos >= 0.58) kind = 'ABSORB_SELL'; // buyers absorbing aggressive sellers
        else kind = 'COIL';                              // balanced churn / tight DMI coil
      } else if (rr >= 1.25 && spAbs >= 8) {
        kind = 'EXPANSION';
      }
    } else if (vr >= 1.35 && rr <= 0.65 && spAbs <= 10) {
      kind = 'COIL';
    }

    state[i] = kind;
    if (kind && kind !== 'EXPANSION') {
      events.push({
        idx: i,
        t: b.t,
        kind,
        volRatio: vr,
        rangeRatio: rr,
        effortResult: er,
        bodyRatio,
        closePos,
        price: b.c
      });
    }
  }

  const last = n - 1;
  return {
    volRatio,
    rangeRatio,
    effortResult,
    state,
    events,
    lastState: state[last] || null,
    lastVolRatio: volRatio[last] ?? 1,
    lastRangeRatio: rangeRatio[last] ?? 1,
    lastEffortResult: effortResult[last] ?? 1
  };
}

/**
 * Combine candle absorption state with Bybit Open Interest % change.
 */
export function classifyOIVerdict(absorbState, oiChgPct) {
  if (!absorbState || absorbState === 'EXPANSION') {
    if (absorbState === 'EXPANSION') return 'WALL BREAK';
    return 'NORMAL';
  }
  if (Number.isFinite(oiChgPct)) {
    if (oiChgPct >= 1.0) return 'TRAP COIL ↑OI';
    if (oiChgPct <= -1.0) return 'UNWIND ↓OI';
  }
  return absorbState === 'ABSORB_BUY'
    ? 'SELL WALL'
    : absorbState === 'ABSORB_SELL'
      ? 'BUY WALL'
      : 'NEUTRAL COIL';
}

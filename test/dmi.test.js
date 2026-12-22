import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOUR_MS,
  TIMEFRAMES,
  bucketStart,
  resampleOHLCV,
  computeDMIMirror,
  computeAlignment
} from '../server/dmi.js';

function makeBars(closes, stepHours = 1, startTs = Date.UTC(2026, 0, 5, 0, 0, 0)) {
  return closes.map((c, i) => {
    const prev = i > 0 ? closes[i - 1] : c * 0.995;
    return {
      t: startTs + i * stepHours * HOUR_MS,
      o: prev,
      h: Math.max(prev, c) * 1.005,
      l: Math.min(prev, c) * 0.995,
      c,
      v: 100 + i,
      turnover: (100 + i) * c,
      confirm: true
    };
  });
}

test('TIMEFRAMES starts strictly at 1h and includes 8h and 3d derived timeframes', () => {
  assert.equal(TIMEFRAMES.length, 9);
  assert.equal(TIMEFRAMES[0].key, '1h');
  assert.equal(TIMEFRAMES[8].key, '1w');
  assert.deepEqual(
    TIMEFRAMES.map(t => t.key),
    ['1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w']
  );
  const h8 = TIMEFRAMES.find(t => t.key === '8h');
  const d3 = TIMEFRAMES.find(t => t.key === '3d');
  assert.equal(h8.source, 'derived');
  assert.equal(h8.parent, '4h');
  assert.equal(d3.source, 'derived');
  assert.equal(d3.parent, '1d');
});

test('resampleOHLCV aggregates 4h bars into exact UTC 8h buckets', () => {
  const start = Date.UTC(2026, 0, 5, 0, 0, 0);
  const bars4h = [
    { t: start + 0 * HOUR_MS, o: 100, h: 105, l: 98, c: 103, v: 10, turnover: 1000, confirm: true },
    { t: start + 4 * HOUR_MS, o: 103, h: 112, l: 101, c: 110, v: 15, turnover: 1500, confirm: true },
    { t: start + 8 * HOUR_MS, o: 110, h: 114, l: 106, c: 108, v: 20, turnover: 2000, confirm: false }
  ];
  const bars8h = resampleOHLCV(bars4h, 8);
  assert.equal(bars8h.length, 2);
  assert.equal(bars8h[0].o, 100);
  assert.equal(bars8h[0].h, 112);
  assert.equal(bars8h[0].l, 98);
  assert.equal(bars8h[0].c, 110);
  assert.equal(bars8h[0].v, 25);
  assert.equal(bars8h[0].turnover, 2500);
  assert.equal(bars8h[0].confirm, true);
  assert.equal(bars8h[1].confirm, false);
});

test('bucketStart aligns 1w candles to Monday 00:00 UTC', () => {
  const wed = Date.UTC(2026, 0, 7, 15, 0, 0); // Wednesday
  const wk = bucketStart(wed, 168);
  const d = new Date(wk);
  assert.equal(d.getUTCDay(), 1);
  assert.equal(d.getUTCHours(), 0);
  assert.equal(d.getUTCMinutes(), 0);
});

test('computeDMIMirror computes +DI/-DI strictly with zero ADX keys', () => {
  const upTrend = Array.from({ length: 40 }, (_, i) => 100 * Math.pow(1.01, i));
  const res = computeDMIMirror(makeBars(upTrend), { len: 14, threshold: 0, rule: 'cross' });
  assert.equal('adx' in res, false);
  assert.equal('ADX' in res, false);
  assert.ok(res.lastPlus > res.lastMinus);
  assert.equal(res.lastDir, 1);
  assert.ok(Math.abs(res.lastSpread - (res.lastPlus - res.lastMinus)) < 1e-9);
});

test('computeDMIMirror detects reversal flip from LONG to SHORT', () => {
  const up = Array.from({ length: 28 }, (_, i) => 100 + i * 2);
  const down = Array.from({ length: 28 }, (_, i) => 156 - i * 3);
  const res = computeDMIMirror(makeBars([...up, ...down]), { len: 10, threshold: 0, rule: 'cross' });
  assert.equal(res.lastDir, -1);
  assert.ok(res.flips.some(f => f.dir === 'SHORT'));
});

test('mirror_sync rule filters flips requiring opposite DI slopes', () => {
  const up = Array.from({ length: 24 }, (_, i) => 100 + i * 2);
  const down = Array.from({ length: 24 }, (_, i) => 148 - i * 2.5);
  const bars = makeBars([...up, ...down]);
  const crossRes = computeDMIMirror(bars, { len: 10, threshold: 0, rule: 'cross' });
  const syncRes = computeDMIMirror(bars, { len: 10, threshold: 0, rule: 'mirror_sync' });
  assert.ok(syncRes.flips.length <= crossRes.flips.length);
  for (const f of syncRes.flips) assert.equal(f.mirrorSync, true);
});

test('computeAlignment summarizes all 9 timeframes accurately', () => {
  const summaries = {};
  TIMEFRAMES.forEach((tf, idx) => {
    summaries[tf.key] = { lastDir: idx < 7 ? 1 : -1, barsSinceFlip: idx === 0 ? 1 : 9, isMirrorSync: idx % 2 === 0 };
  });
  const align = computeAlignment(summaries);
  assert.equal(align.bullCount, 7);
  assert.equal(align.bearCount, 2);
  assert.equal(align.score, 7);
  assert.equal(align.bias, 'LONG');
  assert.equal(align.freshFlips, 1);
});

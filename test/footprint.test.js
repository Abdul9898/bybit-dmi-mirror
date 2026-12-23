import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSpotPerpBasis,
  computeOIDeltas,
  createOrderbookTracker,
  createTradeFlowTracker,
  createLiquidationTracker,
  estimateLiquidationClusters,
  computeAnomalyScore,
  classifyAnnouncement
} from '../server/footprint.js';

const HOUR_MS = 3600 * 1000;

test('computeSpotPerpBasis calculates perp-spot and mark-index basis in bps accurately', () => {
  const basis = computeSpotPerpBasis(
    { lastPrice: 100.15, markPrice: 100.10, indexPrice: 100.00, price24hPcnt: 2 },
    { lastPrice: 100.00 }
  );
  assert.equal(basis.markIndexBps, 10);
  assert.equal(basis.perpSpotBps, 15);
  assert.equal(basis.regime, 'PERP_OVERHEATED');

  const panic = computeSpotPerpBasis(
    { lastPrice: 99.80, markPrice: 99.85, indexPrice: 100.00, price24hPcnt: -3 },
    { lastPrice: 100.00 }
  );
  assert.equal(panic.regime, 'PANIC_DISCOUNT');
});

test('computeOIDeltas returns 1h, 4h, and 24h percentage changes', () => {
  const now = Date.UTC(2026, 11, 23, 0, 0, 0);
  const series = [];
  for (let h = 24; h >= 0; h--) {
    series.push({ t: now - h * HOUR_MS, oi: 100 + (24 - h) });
  }
  const d = computeOIDeltas(series);
  assert.equal(d.latestOI, 124);
  assert.equal(d.oiChg1h, Number((((124 - 123) / 123) * 100).toFixed(2)));
  assert.equal(d.oiChg4h, Number((((124 - 120) / 120) * 100).toFixed(2)));
  assert.equal(d.oiChg24h, 24);
});

test('createOrderbookTracker detects wall reload (iceberg proxy) vs pull (spoof proxy)', () => {
  const tracker = createOrderbookTracker({ wallMult: 2.5 });
  const baseBids = [
    ['99.9', '100'], ['99.8', '100'], ['99.7', '100'], ['99.6', '100'], ['99.5', '1500']
  ];
  const baseAsks = [
    ['100.1', '100'], ['100.2', '100'], ['100.3', '100'], ['100.4', '100'], ['100.5', '1200']
  ];
  const snap1 = tracker.update('TESTUSDT', { ts: 1000, b: baseBids, a: baseAsks });
  assert.ok(snap1.walls.some(w => w.side === 'BID' && w.price === 99.5));
  assert.ok(snap1.walls.some(w => w.side === 'ASK' && w.price === 100.5));

  // Snapshot 2: bid wall held despite heavy executed flow (RELOAD_BID), ask wall vanished with 0 fill (PULL_ASK)
  const snap2 = tracker.update(
    'TESTUSDT',
    {
      ts: 15000,
      b: baseBids,
      a: [['100.1', '100'], ['100.2', '100'], ['100.3', '100'], ['100.4', '100'], ['100.5', '50']]
    },
    (price, side) => (price === 99.5 && side === 'BID' ? 60000 : 0)
  );
  assert.ok(snap2.events.some(e => e.kind === 'RELOAD_BID' && e.price === 99.5));
  assert.ok(snap2.events.some(e => e.kind === 'PULL_ASK' && e.price === 100.5));
});

test('createTradeFlowTracker tracks CVD, BT block prints, and hidden RPI prints', () => {
  const flow = createTradeFlowTracker({ defaultLargeUsd: 50000 });
  const now = Date.now();
  flow.ingest('SOLUSDT', [
    { T: now, S: 'Buy', p: '200', v: '100', BT: false, RPI: false },     // $20k buy
    { T: now, S: 'Sell', p: '200', v: '50', BT: false, RPI: true },     // $10k RPI sell
    { T: now, S: 'Buy', p: '200', v: '600', BT: true, RPI: false }      // $120k block buy
  ]);
  const sum = flow.summarize('SOLUSDT');
  assert.equal(sum.buyUsd1h, 140000);
  assert.equal(sum.sellUsd1h, 10000);
  assert.equal(sum.cvd1h, 130000);
  assert.equal(sum.blockVol1h, 120000);
  assert.equal(sum.rpiVol1h, 10000);
  assert.equal(sum.recentPrints.length, 2);
  assert.ok(flow.consumeVolumeAtPrice('SOLUSDT', 200) >= 150000);
});

test('createLiquidationTracker maps Bybit S=Buy to LONG liquidated and S=Sell to SHORT liquidated', () => {
  const liq = createLiquidationTracker();
  const now = Date.now();
  liq.ingest('BTCUSDT', [
    { T: now, S: 'Buy', p: '90000', v: '1' },   // LONG liquidated ($90k)
    { T: now, S: 'Sell', p: '90000', v: '0.2' } // SHORT liquidated ($18k)
  ]);
  const sum = liq.summarize('BTCUSDT');
  assert.equal(sum.longLiq1h, 90000);
  assert.equal(sum.shortLiq1h, 18000);
  assert.equal(sum.dominant, 'LONG_FLUSH');
});

test('estimateLiquidationClusters builds labeled short above and long below estimates', () => {
  const bars = Array.from({ length: 30 }, (_, i) => ({
    t: Date.UTC(2026, 11, 20) + i * HOUR_MS,
    o: 100, h: 101, l: 99, c: 100, v: 500
  }));
  const est = estimateLiquidationClusters(bars, {
    currentPrice: 100,
    oiValueUsd: 10_000_000,
    buyRatio: 0.65
  });
  assert.equal(est.estimated, true);
  assert.ok(est.nearestShortLiq && est.nearestShortLiq.price > 100);
  assert.ok(est.nearestLongLiq && est.nearestLongLiq.price < 100);
  assert.equal(est.longSharePct, 65);
});

test('computeAnomalyScore flags quiet accumulation and classifyAnnouncement tags delistings', () => {
  const an = computeAnomalyScore({
    volRatio: 2.8,
    rangeRatio: 0.6,
    oiChg1h: 3.5,
    fundingRate: 0.0008,
    basisBps: 18,
    buyRatio: 0.72,
    absorbState: 'ABSORB_BUY',
    liqTotal1h: 500000,
    oiValueUsd: 100_000_000,
    blockVol1h: 250000
  });
  assert.ok(an.score >= 70);
  assert.equal(an.label, 'QUIET_ACCUM');
  assert.ok(an.drivers.length > 0);

  const ann = classifyAnnouncement({
    title: 'Bybit Will Delist XYZUSDT Perpetual Contract',
    description: 'Trading will terminate next week.',
    type: { key: 'delistings', title: 'Delistings' },
    url: 'https://announcements.bybit.com/example',
    publishTime: 1700000000000
  });
  assert.equal(ann.catalystTag, 'DELIST');
  assert.equal(ann.severity, 'high');
});

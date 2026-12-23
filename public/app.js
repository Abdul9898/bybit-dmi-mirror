/**
 * Bybit V5 Linear Futures — DMI Mirror Terminal Frontend (+DI / −DI ONLY, ZERO ADX)
 * Optimized for silky 60–120fps rendering with cached canvas palettes, rAF coalescing,
 * event delegation, and zero DOM listener churn.
 */

const TIMEFRAMES = [
  { key: '1h',  label: '1h',  source: 'native' },
  { key: '2h',  label: '2h',  source: 'native' },
  { key: '4h',  label: '4h',  source: 'native' },
  { key: '6h',  label: '6h',  source: 'native' },
  { key: '8h',  label: '8h',  source: 'derived' },
  { key: '12h', label: '12h', source: 'native' },
  { key: '1d',  label: '1d',  source: 'native' },
  { key: '3d',  label: '3d',  source: 'derived' },
  { key: '1w',  label: '1w',  source: 'native' }
];

const state = {
  tab: 'chart',
  symbol: null,
  tf: '4h',
  chartMode: 'mirror',   // 'mirror' | 'overlay'
  showSpread: true,
  barsCount: 100,
  scanFilter: 'all',
  alertTfFilter: 'all',
  alertSideFilter: 'all',
  hoverIdx: -1,
  snapshot: null,        // latest /api/state
  candles: null,         // latest /api/candles for active (symbol, tf)
  footprint: null,       // latest /api/footprint for active symbol
  wsOpen: false
};

let ws = null;
let candleFetchTimer = null;
let footprintPollTimer = null;
let candleAbort = null;
let footprintAbort = null;
let renderRaf = 0;
let chartRaf = 0;
let resizeRaf = 0;
let dirtyAll = false;
let lastPairSig = '';
let lastStackSig = '';
let lastAlertsSig = '';
let lastScannerSig = '';
let lastFpSig = '';
const seenToastKeys = new Set();

// Cached theme palette (avoid getComputedStyle & slow color-mix inside Canvas loops)
let paletteCache = null;

function parseHexRgb(hex, fb) {
  const m = String(hex || '').trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return fb;
  const h = m[1].length === 3 ? m[1].split('').map(c => c + c).join('') : m[1];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
const rgba = (rgb, a) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;

function invalidatePalette() {
  paletteCache = null;
}

function getColors() {
  if (paletteCache) return paletteCache;
  const isLight = document.documentElement.getAttribute('data-theme') === 'light';
  const cs = getComputedStyle(document.documentElement);
  const pick = (v, fb) => cs.getPropertyValue(v).trim() || fb;

  const bull = pick('--bull', isLight ? '#0f8f58' : '#2ad38d');
  const bear = pick('--bear', isLight ? '#cb2c44' : '#f0566b');
  const warn = pick('--warn', isLight ? '#b36b09' : '#ebb352');
  const accent = pick('--accent', isLight ? '#2c3542' : '#dbe2ec');
  const fg = pick('--fg', isLight ? '#11161f' : '#f1f5f9');
  const muted = pick('--muted', isLight ? '#566375' : '#93a0b2');
  const bg = pick('--surface', isLight ? '#f4f6f9' : '#13171f');

  const bullRgb = parseHexRgb(bull, isLight ? [15, 143, 88] : [42, 211, 141]);
  const bearRgb = parseHexRgb(bear, isLight ? [203, 44, 68] : [240, 86, 107]);
  const warnRgb = parseHexRgb(warn, isLight ? [179, 107, 9] : [235, 179, 82]);
  const accentRgb = parseHexRgb(accent, isLight ? [44, 53, 66] : [219, 226, 236]);
  const fgRgb = parseHexRgb(fg, isLight ? [17, 22, 31] : [241, 245, 249]);
  const mutedRgb = parseHexRgb(muted, isLight ? [86, 99, 117] : [147, 160, 178]);

  paletteCache = {
    isLight, bg, fg, muted, accent, bull, bear, warn,
    grid: isLight ? 'rgba(71,85,105,0.16)' : 'rgba(203,214,229,0.10)',
    zero: isLight ? 'rgba(44,53,66,0.58)' : 'rgba(219,226,236,0.46)',
    crosshair: rgba(accentRgb, isLight ? 0.55 : 0.45),
    bullFill: rgba(bullRgb, 0.16),
    bullFillTop: rgba(bullRgb, 0.24),
    bullFillZero: rgba(bullRgb, 0.02),
    bullHist: rgba(bullRgb, 0.34),
    bullDash: rgba(bullRgb, 0.65),
    bearFill: rgba(bearRgb, 0.16),
    bearFillBot: rgba(bearRgb, 0.24),
    bearFillZero: rgba(bearRgb, 0.02),
    bearHist: rgba(bearRgb, 0.34),
    bearDash: rgba(bearRgb, 0.65),
    warnBand: rgba(warnRgb, 0.12),
    mutedText: rgba(mutedRgb, 0.92),
    fgText: rgba(fgRgb, 0.95),
    accentLine: rgba(accentRgb, 0.88),
    pillBg: isLight ? 'rgba(255,255,255,0.94)' : 'rgba(20,25,34,0.94)',
    pillBorder: rgba(accentRgb, 0.32)
  };
  return paletteCache;
}

// ── Formatting ──
function priceDecimals(p) {
  if (!Number.isFinite(p) || p <= 0) return 2;
  if (p >= 1000) return 1;
  if (p >= 10) return 2;
  if (p >= 1) return 4;
  if (p >= 0.01) return 5;
  return 7;
}
function fmtPrice(v) {
  if (!Number.isFinite(v) || v === 0) return '—';
  const d = priceDecimals(v);
  return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtUsdCompact(v) {
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
  return `$${v.toFixed(0)}`;
}
function fmtFunding(r) {
  if (!Number.isFinite(r)) return '—';
  const pct = r * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(4)}%`;
}
function fmtSigned(v, dec = 1) {
  if (!Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(dec)}`;
}
function fmtTimeShort(ts, tfKey) {
  const d = new Date(ts);
  const mon = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  return tfKey === '1d' || tfKey === '3d' || tfKey === '1w' ? `${mon}/${day}` : `${mon}/${day} ${hh}:00`;
}
function fmtTimeFull(ts) {
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 16);
}
function fmtUsdSigned(v) {
  if (!Number.isFinite(v) || v === 0) return '$0';
  return `${v > 0 ? '+' : '−'}${fmtUsdCompact(Math.abs(v))}`;
}
function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function safeUrl(u) {
  try {
    const parsed = new URL(String(u || ''), location.href);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : '#';
  } catch {
    return '#';
  }
}

// ── Canvas Metrics Cache (avoids getBoundingClientRect reflows during hover) ──
const canvasMetrics = new WeakMap();

function measureCanvas(cv) {
  const rect = cv.getBoundingClientRect();
  const w = Math.max(100, Math.floor(rect.width));
  const h = Math.max(60, Math.floor(rect.height));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (cv.width !== w * dpr || cv.height !== h * dpr) {
    cv.width = w * dpr;
    cv.height = h * dpr;
  }
  const m = { w, h, dpr, left: rect.left };
  canvasMetrics.set(cv, m);
  return m;
}

function prepCanvas(cv, forceMeasure = false) {
  let m = canvasMetrics.get(cv);
  if (!m || forceMeasure || !cv.width || !cv.height) m = measureCanvas(cv);
  const ctx = cv.getContext('2d', { alpha: true });
  ctx.setTransform(m.dpr, 0, 0, m.dpr, 0, 0);
  ctx.clearRect(0, 0, m.w, m.h);
  return { ctx, w: m.w, h: m.h };
}

function clearCanvasMetrics() {
  for (const id of ['priceCanvas', 'dmiCanvas']) {
    const el = document.getElementById(id);
    if (el) canvasMetrics.delete(el);
  }
}

// ── Frame Coalescing ──
function scheduleRender() {
  if (document.hidden) {
    dirtyAll = true;
    return;
  }
  if (renderRaf) return;
  renderRaf = requestAnimationFrame(() => {
    renderRaf = 0;
    dirtyAll = false;
    renderAll();
  });
}

function scheduleChartDraw() {
  if (chartRaf || document.hidden || state.tab !== 'chart') return;
  chartRaf = requestAnimationFrame(() => {
    chartRaf = 0;
    renderChartArea(false);
  });
}

// ── API Calls ──
async function fetchState() {
  const res = await fetch('/api/state', { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  applySnapshot(await res.json());
}

async function fetchCandles() {
  if (!state.symbol || !state.tf) return;
  if (candleAbort) candleAbort.abort();
  candleAbort = new AbortController();
  const reqSym = state.symbol;
  const reqTf = state.tf;
  try {
    const qs = new URLSearchParams({ symbol: reqSym, tf: reqTf });
    const res = await fetch(`/api/candles?${qs}`, { cache: 'no-store', signal: candleAbort.signal });
    if (!res.ok) return;
    const data = await res.json();
    if (reqSym !== state.symbol || reqTf !== state.tf) return;
    state.candles = data;
    if (state.tab === 'chart') {
      renderSnapshot(activePair());
      scheduleChartDraw();
    }
  } catch (err) {
    if (err.name !== 'AbortError') console.error('Candle fetch failed:', err);
  }
}

async function fetchFootprint() {
  if (!state.symbol) return;
  if (footprintAbort) footprintAbort.abort();
  footprintAbort = new AbortController();
  const reqSym = state.symbol;
  try {
    const res = await fetch(`/api/footprint?symbol=${encodeURIComponent(reqSym)}`, {
      cache: 'no-store',
      signal: footprintAbort.signal
    });
    if (!res.ok) return;
    const data = await res.json();
    if (reqSym !== state.symbol) return;
    state.footprint = data;
    if (state.tab === 'footprint') renderFootprint();
  } catch (err) {
    if (err.name !== 'AbortError') console.error('Footprint fetch failed:', err);
  }
}

function scheduleCandleRefresh() {
  if (candleFetchTimer) return;
  candleFetchTimer = setTimeout(() => {
    candleFetchTimer = null;
    if (!document.hidden) fetchCandles();
  }, 300);
}

async function pushConfig(patch) {
  const res = await fetch('/api/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch)
  });
  if (res.ok) fetchCandles();
}

function applySnapshot(snap) {
  state.snapshot = snap;
  if (!state.symbol && snap.pairs?.length) {
    state.symbol = snap.pairs[0].symbol;
  } else if (state.symbol && snap.pairs?.length && !snap.pairs.some(p => p.symbol === state.symbol)) {
    state.symbol = snap.pairs[0].symbol;
  }
  if (snap.dmiOpts) {
    const lenEl = document.getElementById('dmiLenInput');
    if (document.activeElement !== lenEl) {
      lenEl.value = snap.dmiOpts.len;
      document.getElementById('dmiLenVal').textContent = snap.dmiOpts.len;
    }
    const thEl = document.getElementById('thresholdSelect');
    if (document.activeElement !== thEl) thEl.value = String(snap.dmiOpts.threshold);
    const ruEl = document.getElementById('ruleSelect');
    if (document.activeElement !== ruEl) ruEl.value = snap.dmiOpts.rule;
  }
  if (Array.isArray(snap.availableSymbols)) {
    const dl = document.getElementById('bybitSymbolsList');
    if (dl.children.length !== snap.availableSymbols.length) {
      dl.innerHTML = snap.availableSymbols.map(s => `<option value="${escHtml(s)}"></option>`).join('');
    }
  }
  scheduleRender();
  if (state.symbol && (!state.candles || state.candles.symbol !== state.symbol || state.candles.tf !== state.tf)) {
    fetchCandles();
  }
}

// ── WebSocket Client ──
function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws`);

  ws.addEventListener('open', () => {
    state.wsOpen = true;
    renderHeaderStatus();
  });

  ws.addEventListener('message', ev => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'snapshot') {
        applySnapshot(msg.data);
      } else if (msg.type === 'status' && state.snapshot) {
        state.snapshot.status = msg.health.status;
        state.snapshot.wsConnected = msg.health.wsConnected;
        state.snapshot.lastError = msg.health.lastError;
        renderHeaderStatus();
      } else if (msg.type === 'updates' && state.snapshot) {
        let activeTouched = false;
        for (const u of msg.batch) {
          const idx = state.snapshot.pairs.findIndex(p => p.symbol === u.symbol);
          if (idx >= 0) state.snapshot.pairs[idx] = u.summary;
          if (u.symbol === state.symbol && u.tfs.includes(state.tf)) activeTouched = true;
        }
        scheduleRender();
        if (activeTouched && state.tab === 'chart') scheduleCandleRefresh();
      } else if (msg.type === 'alert' && msg.alert && state.snapshot) {
        const a = msg.alert;
        const key = `${a.symbol}|${a.tf}|${a.t}|${a.dir}`;
        const existing = state.snapshot.alerts.find(x => `${x.symbol}|${x.tf}|${x.t}|${x.dir}` === key);
        if (existing) {
          existing.confirm = a.confirm;
        } else {
          state.snapshot.alerts.unshift(a);
          state.snapshot.alerts.sort((x, y) => y.t - x.t);
          if (state.snapshot.alerts.length > 100) state.snapshot.alerts.length = 100;
        }
        renderHeaderStatus();
        if (state.tab === 'alerts') renderAlerts();
        if (a.live && !seenToastKeys.has(key)) {
          seenToastKeys.add(key);
          showToast(a);
        }
      }
    } catch (err) {
      console.error('WS parse error:', err);
    }
  });

  ws.addEventListener('close', () => {
    state.wsOpen = false;
    renderHeaderStatus();
    setTimeout(connectWS, 2500);
  });
}

function showToast(a) {
  const stack = document.getElementById('toastStack');
  const el = document.createElement('div');
  const isL = a.dir === 'LONG';
  el.className = `toast ${isL ? 'bull' : 'bear'}`;
  el.innerHTML = `
    <div class="toast-title">${isL ? '▲ LONG' : '▼ SHORT'} · ${escHtml(a.symbol)} (${escHtml(a.tf)})</div>
    <div class="toast-sub">+DI ${a.plus.toFixed(1)} / −DI ${a.minus.toFixed(1)} · Δ ${fmtSigned(a.spread)} · $${fmtPrice(a.price)}</div>
  `;
  el.addEventListener('click', () => {
    state.symbol = a.symbol;
    state.tf = a.tf;
    state.tab = 'chart';
    state.hoverIdx = -1;
    fetchCandles();
    scheduleRender();
    el.remove();
  });
  stack.prepend(el);
  while (stack.children.length > 4) stack.lastChild.remove();
  setTimeout(() => el.remove(), 6500);
}

// ── Renderers (diffed in place to avoid DOM thrashing & preserve scroll) ──
function renderHeaderStatus() {
  const snap = state.snapshot;
  const dot = document.getElementById('connDot');
  const lbl = document.getElementById('connLabel');
  const banner = document.getElementById('errorBanner');

  if (!snap) {
    dot.className = 'status-dot';
    lbl.textContent = 'LOADING';
    return;
  }

  if (snap.status === 'live' && snap.wsConnected && state.wsOpen) {
    dot.className = 'status-dot live';
    lbl.textContent = 'BYBIT LIVE WS';
    banner.classList.add('hidden');
  } else if (snap.status === 'live') {
    dot.className = 'status-dot live';
    lbl.textContent = 'BYBIT REST LIVE';
    banner.classList.add('hidden');
  } else if (snap.status === 'error') {
    dot.className = 'status-dot error';
    lbl.textContent = 'BYBIT OFFLINE';
    document.getElementById('errorBannerMsg').textContent = snap.lastError || 'Cannot reach Bybit V5 API.';
    banner.classList.remove('hidden');
  } else {
    dot.className = 'status-dot';
    lbl.textContent = 'CONNECTING';
    banner.classList.add('hidden');
  }

  document.getElementById('alertsEnvState').textContent = snap.alertsEnabled ? 'ON' : 'OFF';
  document.getElementById('alertCountBadge').textContent = snap.alerts?.length || 0;
}

function renderTabs() {
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === state.tab);
  });
  document.getElementById('view-chart').classList.toggle('hidden', state.tab !== 'chart');
  document.getElementById('view-stack').classList.toggle('hidden', state.tab !== 'stack');
  document.getElementById('view-scanner').classList.toggle('hidden', state.tab !== 'scanner');
  document.getElementById('view-footprint').classList.toggle('hidden', state.tab !== 'footprint');
  document.getElementById('view-alerts').classList.toggle('hidden', state.tab !== 'alerts');
  document.getElementById('mtfStripSection').classList.toggle('hidden', state.tab === 'scanner' || state.tab === 'alerts' || state.tab === 'footprint');
}

function renderPairStrip() {
  const pairs = state.snapshot?.pairs || [];
  const el = document.getElementById('pairStrip');
  if (pairs.length === 0) {
    if (lastPairSig !== '__empty__') {
      lastPairSig = '__empty__';
      el.innerHTML = `<span class="muted mono-sm">Waiting for Bybit linear perpetual data…</span>`;
    }
    return;
  }

  const sig = pairs.map(p => p.symbol).join(',');
  if (sig !== lastPairSig) {
    lastPairSig = sig;
    el.innerHTML = pairs.map(p => `
      <button type="button" class="pair-chip" data-sym="${escHtml(p.symbol)}">
        <span class="pair-dot"></span>
        <span class="mono-sm">${escHtml(p.symbol.replace('USDT', ''))}</span>
        <span class="mono-num" data-chg></span>
        <span class="muted mono-num" data-score></span>
      </button>`).join('');
  }

  const buttons = el.children;
  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i];
    const btn = buttons[i];
    if (!btn) continue;
    btn.classList.toggle('active', p.symbol === state.symbol);
    const dot = btn.querySelector('.pair-dot');
    const biasCls = p.align.bias === 'LONG' ? 'bull' : p.align.bias === 'SHORT' ? 'bear' : '';
    const dotCls = biasCls ? `pair-dot ${biasCls}` : 'pair-dot';
    if (dot.className !== dotCls) dot.className = dotCls;

    const chgEl = btn.querySelector('[data-chg]');
    const chg = p.ticker?.price24hPcnt;
    if (Number.isFinite(chg)) {
      chgEl.textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(1)}%`;
      chgEl.className = `mono-num ${chg >= 0 ? 'text-bull' : 'text-bear'}`;
    } else {
      chgEl.textContent = '';
    }
    const scEl = btn.querySelector('[data-score]');
    const scTxt = `${p.align.score}/9`;
    if (scEl.textContent !== scTxt) scEl.textContent = scTxt;
  }
}

function activePair() {
  return state.snapshot?.pairs?.find(p => p.symbol === state.symbol) || null;
}

function renderMTFStrip(pair) {
  if (!pair) return;
  document.getElementById('activePairTitle').textContent = pair.symbol;
  document.getElementById('activePairPrice').textContent = `$${fmtPrice(pair.price)}`;

  const chg = pair.ticker?.price24hPcnt;
  const chgEl = document.getElementById('activePairChg');
  if (Number.isFinite(chg)) {
    chgEl.textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`;
    chgEl.className = `pair-chg mono-num ${chg >= 0 ? 'text-bull' : 'text-bear'}`;
  } else {
    chgEl.textContent = '—';
    chgEl.className = 'pair-chg mono-num muted';
  }

  const fEl = document.getElementById('activeFunding');
  const fr = pair.ticker?.fundingRate;
  fEl.textContent = fmtFunding(fr);
  fEl.className = `mono-num ${Number.isFinite(fr) ? (fr >= 0 ? 'text-bull' : 'text-bear') : ''}`;
  document.getElementById('activeOI').textContent = fmtUsdCompact(pair.ticker?.openInterestValue);
  document.getElementById('activeVol').textContent = fmtUsdCompact(pair.ticker?.turnover24h);

  const al = pair.align;
  const badge = document.getElementById('alignmentSummary');
  if (al.bias === 'LONG') {
    badge.textContent = al.bullCount === 9 ? '9/9 FULL LONG MIRROR' : `${al.bullCount}/9 LONG MIRROR`;
    badge.className = 'align-badge bull';
  } else if (al.bias === 'SHORT') {
    badge.textContent = al.bearCount === 9 ? '9/9 FULL SHORT MIRROR' : `${al.bearCount}/9 SHORT MIRROR`;
    badge.className = 'align-badge bear';
  } else {
    badge.textContent = 'MIXED MIRROR';
    badge.className = 'align-badge';
  }
  document.getElementById('mirrorStateTag').textContent = `${al.mirrorCount}/9 opp. slope · ${al.freshFlips} fresh flip${al.freshFlips === 1 ? '' : 's'}`;
  document.getElementById('bullBearRatio').textContent = `${al.bullCount}L / ${al.bearCount}S`;

  // Patch alignment gauge segments in place
  const gauge = document.getElementById('alignmentGauge');
  if (gauge.children.length !== TIMEFRAMES.length) {
    gauge.innerHTML = TIMEFRAMES.map(tf => `<div class="gauge-seg" title="${tf.label}"></div>`).join('');
  }
  TIMEFRAMES.forEach((tf, i) => {
    const d = pair.tfs[tf.key];
    const cls = d?.lastDir === 1 ? 'gauge-seg bull' : d?.lastDir === -1 ? 'gauge-seg bear' : 'gauge-seg';
    const seg = gauge.children[i];
    if (seg.className !== cls) seg.className = cls;
    const ttl = `${tf.label}: ${d?.lastDir === 1 ? 'LONG' : d?.lastDir === -1 ? 'SHORT' : 'FLAT'}`;
    if (seg.title !== ttl) seg.title = ttl;
  });

  // Patch 9-TF cards in place
  const grid = document.getElementById('tfGrid');
  if (grid.children.length !== TIMEFRAMES.length) {
    grid.innerHTML = TIMEFRAMES.map(tf => `
      <button type="button" class="tf-card" data-tf="${tf.key}">
        <div class="tf-top">
          <span class="tf-name">${tf.label}${tf.source === 'derived' ? '*' : ''}</span>
          <span class="tf-dir" data-dir></span>
        </div>
        <div class="tf-mid">
          <span class="text-bull" data-p></span>
          <span class="text-bear" data-m></span>
        </div>
        <div class="tf-bar">
          <div class="half right"><div class="fill bear" data-fb style="width:0%"></div></div>
          <div class="center-line"></div>
          <div class="half left"><div class="fill bull" data-fl style="width:0%"></div></div>
        </div>
        <div class="tf-bot">
          <span data-sync></span>
          <span data-age></span>
        </div>
      </button>`).join('');
  }

  TIMEFRAMES.forEach((tf, i) => {
    const d = pair.tfs[tf.key];
    const card = grid.children[i];
    if (!d || !card) return;
    const isL = d.lastDir === 1;
    const isS = d.lastDir === -1;
    const fresh = d.barsSinceFlip <= 2;
    const pct = Math.min(100, (Math.abs(d.lastSpread) / 40) * 100);
    card.classList.toggle('active', tf.key === state.tf);

    const dirEl = card.querySelector('[data-dir]');
    dirEl.className = `tf-dir ${isL ? 'text-bull' : isS ? 'text-bear' : 'muted'}`;
    dirEl.textContent = `${fresh ? '★' : ''}${isL ? 'LONG' : isS ? 'SHORT' : 'FLAT'}`;
    card.querySelector('[data-p]').textContent = d.lastPlus.toFixed(1);
    card.querySelector('[data-m]').textContent = d.lastMinus.toFixed(1);
    card.querySelector('[data-fb]').style.width = isS ? `${pct}%` : '0%';
    card.querySelector('[data-fl]').style.width = isL ? `${pct}%` : '0%';
    card.querySelector('[data-sync]').textContent = d.isMirrorSync ? '⇄ sync' : d.expanding ? 'exp' : 'cnt';
    card.querySelector('[data-age]').textContent = d.barsSinceFlip < 999 ? `${d.barsSinceFlip}b` : '—';
  });
}

function renderSnapshot(pair) {
  if (!pair) return;
  const d = pair.tfs[state.tf];
  if (!d) return;

  document.getElementById('snapTfLabel').textContent = state.tf;
  const dirEl = document.getElementById('snapDirection');
  if (d.lastDir === 1) {
    dirEl.textContent = d.barsSinceFlip <= 1 ? '▲ LONG FLIP' : 'LONG';
    dirEl.className = 'snap-dir text-bull';
  } else if (d.lastDir === -1) {
    dirEl.textContent = d.barsSinceFlip <= 1 ? '▼ SHORT FLIP' : 'SHORT';
    dirEl.className = 'snap-dir text-bear';
  } else {
    dirEl.textContent = 'NEUTRAL';
    dirEl.className = 'snap-dir muted';
  }

  document.getElementById('snapMirrorTag').textContent = d.isMirrorSync ? '⇄ Mirror Sync' : d.expanding ? 'Expanding' : 'Contracting';
  document.getElementById('snapPlusDI').textContent = d.lastPlus.toFixed(1);
  document.getElementById('snapMinusDI').textContent = d.lastMinus.toFixed(1);
  const maxS = Math.max(50, d.lastPlus, d.lastMinus);
  document.getElementById('snapPlusBar').style.width = `${Math.min(100, (d.lastPlus / maxS) * 100)}%`;
  document.getElementById('snapMinusBar').style.width = `${Math.min(100, (d.lastMinus / maxS) * 100)}%`;

  const spEl = document.getElementById('snapSpread');
  spEl.textContent = fmtSigned(d.lastSpread, 2);
  spEl.className = `mono-num ${d.lastSpread >= 0 ? 'text-bull' : 'text-bear'}`;
  document.getElementById('snapLastFlip').textContent = d.barsSinceFlip < 999 ? `${d.lastFlipDir === 1 ? 'L' : 'S'} · ${d.barsSinceFlip}b ago` : 'None';

  const psEl = document.getElementById('snapPlusSlope');
  psEl.textContent = `${d.plusSlope >= 0 ? '↗' : '↘'} ${fmtSigned(d.plusSlope, 2)}`;
  psEl.className = `mono-num ${d.plusSlope >= 0 ? 'text-bull' : 'muted'}`;

  const msEl = document.getElementById('snapMinusSlope');
  msEl.textContent = `${d.minusSlope >= 0 ? '↗' : '↘'} ${fmtSigned(d.minusSlope, 2)}`;
  msEl.className = `mono-num ${d.minusSlope >= 0 ? 'text-bear' : 'muted'}`;

  document.getElementById('snapRatio').textContent = d.lastMinus > 0.01 ? `${(d.lastPlus / d.lastMinus).toFixed(2)}×` : '—';
  document.getElementById('snapCandleState').textContent = d.lastConfirmed ? 'Closed' : 'Forming';

  document.getElementById('snapFlipsTf').textContent = state.tf;
  const feedEl = document.getElementById('pairFlipFeed');
  const flips = state.candles?.symbol === pair.symbol && state.candles?.tf === state.tf
    ? [...(state.candles.flips || [])].reverse().slice(0, 12)
    : [];
  const nextHtml = flips.length === 0
    ? `<p class="muted mono-sm">No crossovers on ${escHtml(state.tf)} under current filter.</p>`
    : flips.map(f => {
      const isL = f.dir === 'LONG';
      return `
        <div class="flip-row">
          <span class="${isL ? 'text-bull' : 'text-bear'} mono-sm"><strong>${isL ? '▲ LONG' : '▼ SHORT'}</strong>${f.mirrorSync ? ' ⇄' : ''}</span>
          <span class="muted mono-num">${fmtSigned(f.spread, 1)} · ${fmtTimeShort(f.t, state.tf)}</span>
        </div>`;
    }).join('');
  if (feedEl.dataset.sig !== nextHtml) {
    feedEl.dataset.sig = nextHtml;
    feedEl.innerHTML = nextHtml;
  }
}

function renderChartArea(forceMeasure = false) {
  const data = state.candles;
  document.getElementById('modeMirrorBtn').classList.toggle('active', state.chartMode === 'mirror');
  document.getElementById('modeOverlayBtn').classList.toggle('active', state.chartMode === 'overlay');
  document.getElementById('dmiPanelLabel').textContent = state.chartMode === 'mirror'
    ? 'DMI MIRROR (+DI UP · −DI INVERTED) · NO ADX'
    : 'DMI OVERLAY (+DI / −DI 0–100) · NO ADX';

  if (!data || !data.bars?.length) return;
  document.getElementById('pricePanelLabel').textContent = `${data.symbol} · ${data.tf.toUpperCase()} · BYBIT LINEAR`;

  const idx = state.hoverIdx >= 0 && state.hoverIdx < data.bars.length ? state.hoverIdx : data.bars.length - 1;
  const b = data.bars[idx];
  const p = data.plusDI[idx];
  const m = data.minusDI[idx];
  const sp = data.spread[idx];
  document.getElementById('chartReadout').innerHTML = `
    <span class="muted">${fmtTimeShort(b.t, data.tf)}</span>
    <span>C <strong>${fmtPrice(b.c)}</strong></span>
    <span class="text-bull">+DI <strong>${p != null ? p.toFixed(2) : '—'}</strong></span>
    <span class="text-bear">−DI <strong>${m != null ? m.toFixed(2) : '—'}</strong></span>
    <span class="${sp >= 0 ? 'text-bull' : 'text-bear'}">Δ <strong>${sp != null ? fmtSigned(sp, 2) : '—'}</strong></span>
  `;

  const c = getColors();
  drawPriceCanvas(data, c, forceMeasure);
  drawDMICanvas(data, c, forceMeasure);
}

function drawPriceCanvas(data, c, forceMeasure) {
  const { ctx, w, h } = prepCanvas(document.getElementById('priceCanvas'), forceMeasure);
  const total = data.bars.length;
  const count = Math.min(state.barsCount, total);
  const start = total - count;
  const padL = 8, padR = 76, padT = 12, padB = 16;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  let minP = Infinity, maxP = -Infinity;
  for (let i = start; i < total; i++) {
    const bi = data.bars[i];
    if (bi.l < minP) minP = bi.l;
    if (bi.h > maxP) maxP = bi.h;
  }
  const margin = (maxP - minP) * 0.08 || 1;
  minP -= margin; maxP += margin;
  const spanP = maxP - minP;

  const xOf = i => padL + ((i - start + 0.5) / count) * plotW;
  const yOf = p => padT + ((maxP - p) / spanP) * plotH;

  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.strokeStyle = c.grid;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let s = 0; s <= 4; s++) {
    const val = minP + (spanP * s) / 4;
    const y = Math.round(yOf(val)) + 0.5;
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
  }
  ctx.stroke();

  ctx.fillStyle = c.mutedText;
  for (let s = 0; s <= 4; s++) {
    const val = minP + (spanP * s) / 4;
    ctx.fillText(fmtPrice(val), w - padR + 7, yOf(val));
  }

  const last = data.bars[total - 1];
  const lastY = Math.round(yOf(last.c)) + 0.5;
  ctx.save();
  ctx.setLineDash([3, 3]);
  ctx.strokeStyle = last.c >= last.o ? c.bullDash : c.bearDash;
  ctx.beginPath(); ctx.moveTo(padL, lastY); ctx.lineTo(w - padR, lastY); ctx.stroke();
  ctx.restore();

  const bodyW = Math.max(2, Math.min(10, (plotW / count) * 0.62));
  for (let i = start; i < total; i++) {
    const b = data.bars[i];
    const x = xOf(i);
    const col = b.c >= b.o ? c.bull : c.bear;
    ctx.strokeStyle = col;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, yOf(b.h)); ctx.lineTo(x, yOf(b.l)); ctx.stroke();
    const yt = yOf(Math.max(b.o, b.c)), yb = yOf(Math.min(b.o, b.c));
    ctx.fillStyle = col;
    ctx.fillRect(x - bodyW / 2, yt, bodyW, Math.max(1.5, yb - yt));

    if (data.flip[i] === 1) {
      const my = Math.min(h - padB - 4, yOf(b.l) + 9);
      ctx.beginPath(); ctx.moveTo(x, my - 5); ctx.lineTo(x - 4.5, my + 3); ctx.lineTo(x + 4.5, my + 3); ctx.closePath(); ctx.fill();
    } else if (data.flip[i] === -1) {
      const my = Math.max(padT + 4, yOf(b.h) - 9);
      ctx.beginPath(); ctx.moveTo(x, my + 5); ctx.lineTo(x - 4.5, my - 3); ctx.lineTo(x + 4.5, my - 3); ctx.closePath(); ctx.fill();
    }
  }

  // Last price pill on silver axis
  const pillY = Math.max(padT + 8, Math.min(h - padB - 8, lastY));
  ctx.fillStyle = c.pillBg;
  ctx.strokeStyle = last.c >= last.o ? c.bullDash : c.bearDash;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(w - padR + 3, pillY - 8, padR - 6, 16, 4);
  ctx.fill(); ctx.stroke();
  ctx.fillStyle = last.c >= last.o ? c.bull : c.bear;
  ctx.fillText(fmtPrice(last.c), w - padR + 7, pillY + 0.5);

  if (state.hoverIdx >= start && state.hoverIdx < total) {
    const hx = Math.round(xOf(state.hoverIdx)) + 0.5;
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = c.crosshair;
    ctx.beginPath(); ctx.moveTo(hx, padT); ctx.lineTo(hx, h - padB); ctx.stroke();
    ctx.restore();
  }
}

function drawDMICanvas(data, c, forceMeasure) {
  const { ctx, w, h } = prepCanvas(document.getElementById('dmiCanvas'), forceMeasure);
  const total = data.bars.length;
  const count = Math.min(state.barsCount, total);
  const start = total - count;
  const padL = 8, padR = 76, padT = 12, padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const isMirror = state.chartMode === 'mirror';

  let maxDI = 45;
  for (let i = start; i < total; i++) {
    const p = data.plusDI[i], m = data.minusDI[i], sp = data.spread[i];
    if (p != null && p > maxDI) maxDI = p;
    if (m != null && m > maxDI) maxDI = m;
    if (isMirror && sp != null && Math.abs(sp) > maxDI) maxDI = Math.abs(sp);
  }
  maxDI = Math.min(100, Math.ceil(maxDI / 10) * 10);

  const xOf = i => padL + ((i - start + 0.5) / count) * plotW;
  const yOf = val => isMirror
    ? padT + ((maxDI - val) / (maxDI * 2)) * plotH
    : padT + ((maxDI - val) / maxDI) * plotH;

  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const levels = isMirror ? [-maxDI, -maxDI / 2, 0, maxDI / 2, maxDI] : [0, maxDI * 0.25, maxDI * 0.5, maxDI * 0.75, maxDI];
  for (const lv of levels) {
    const y = Math.round(yOf(lv)) + 0.5;
    ctx.strokeStyle = lv === 0 ? c.zero : c.grid;
    ctx.lineWidth = lv === 0 ? 1.25 : 1;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillStyle = lv === 0 ? c.fgText : c.mutedText;
    ctx.fillText(isMirror && lv > 0 ? `+${lv.toFixed(0)}` : lv.toFixed(0), w - padR + 7, y);
  }

  const zeroY = yOf(0);
  if (isMirror) {
    const th = data.dmiOpts?.threshold || 0;
    if (th > 0) {
      ctx.fillStyle = c.warnBand;
      ctx.fillRect(padL, yOf(th), plotW, yOf(-th) - yOf(th));
    }

    const fillSide = (arr, sign, gTop, gBot) => {
      ctx.beginPath();
      let started = false, lastX = padL;
      for (let i = start; i < total; i++) {
        if (arr[i] == null) continue;
        const x = xOf(i), y = yOf(sign * arr[i]);
        if (!started) { ctx.moveTo(x, zeroY); ctx.lineTo(x, y); started = true; } else ctx.lineTo(x, y);
        lastX = x;
      }
      if (started) {
        ctx.lineTo(lastX, zeroY);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, sign > 0 ? padT : zeroY, 0, sign > 0 ? zeroY : h - padB);
        grad.addColorStop(0, gTop);
        grad.addColorStop(1, gBot);
        ctx.fillStyle = grad;
        ctx.fill();
      }
    };
    fillSide(data.plusDI, 1, c.bullFillTop, c.bullFillZero);
    fillSide(data.minusDI, -1, c.bearFillZero, c.bearFillBot);

    if (state.showSpread) {
      const bw = Math.max(1.5, (plotW / count) * 0.45);
      for (let i = start; i < total; i++) {
        const sp = data.spread[i];
        if (sp == null) continue;
        const x = xOf(i), y = yOf(sp);
        ctx.fillStyle = sp >= 0 ? c.bullHist : c.bearHist;
        ctx.fillRect(x - bw / 2, Math.min(y, zeroY), bw, Math.abs(y - zeroY));
      }
    }
  }

  const drawLine = (arr, sign, color, lw = 2) => {
    ctx.beginPath();
    let started = false;
    for (let i = start; i < total; i++) {
      if (arr[i] == null) continue;
      const x = xOf(i), y = yOf(sign * arr[i]);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
  };

  drawLine(data.plusDI, 1, c.bull, 2);
  drawLine(data.minusDI, isMirror ? -1 : 1, c.bear, 2);
  if (state.showSpread && isMirror) drawLine(data.spread, 1, c.accentLine, 1.5);

  for (let i = start; i < total; i++) {
    if (!data.flip[i]) continue;
    const x = xOf(i);
    const y = isMirror ? zeroY : yOf(((data.plusDI[i] || 0) + (data.minusDI[i] || 0)) / 2);
    ctx.fillStyle = data.flip[i] === 1 ? c.bull : c.bear;
    ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = c.bg; ctx.lineWidth = 1.5; ctx.stroke();
  }

  ctx.fillStyle = c.mutedText;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const ticks = Math.min(6, Math.max(3, Math.floor(plotW / 110)));
  for (let t = 0; t < ticks; t++) {
    const idx = start + Math.round((t / (ticks - 1)) * (count - 1));
    if (idx >= start && idx < total) {
      ctx.fillText(fmtTimeShort(data.bars[idx].t, data.tf), xOf(idx), h - padB + 6);
    }
  }

  if (state.hoverIdx >= start && state.hoverIdx < total) {
    const hx = Math.round(xOf(state.hoverIdx)) + 0.5;
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = c.crosshair;
    ctx.beginPath(); ctx.moveTo(hx, padT); ctx.lineTo(hx, h - padB); ctx.stroke();
    ctx.restore();
  }
}

function drawMiniMirror(canvas, tfSummary, c, forceMeasure) {
  const { ctx, w, h } = prepCanvas(canvas, forceMeasure);
  const pArr = tfSummary.miniPlus || [];
  const mArr = tfSummary.miniMinus || [];
  const fArr = tfSummary.miniFlips || [];
  const count = pArr.length;
  if (count < 2) return;

  let maxDI = 40;
  for (let i = 0; i < count; i++) {
    if (pArr[i] != null && pArr[i] > maxDI) maxDI = pArr[i];
    if (mArr[i] != null && mArr[i] > maxDI) maxDI = mArr[i];
  }
  maxDI = Math.min(100, Math.ceil(maxDI / 10) * 10);

  const padX = 4, padY = 8;
  const xOf = i => padX + (i / (count - 1)) * (w - padX * 2);
  const yOf = val => padY + ((maxDI - val) / (maxDI * 2)) * (h - padY * 2);
  const zeroY = yOf(0);

  ctx.strokeStyle = c.zero;
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(padX, Math.round(zeroY) + 0.5); ctx.lineTo(w - padX, Math.round(zeroY) + 0.5); ctx.stroke();

  const renderSide = (arr, sign, color, fill) => {
    ctx.beginPath();
    let started = false, lastX = padX;
    for (let i = 0; i < count; i++) {
      if (arr[i] == null) continue;
      const x = xOf(i), y = yOf(sign * arr[i]);
      if (!started) { ctx.moveTo(x, zeroY); ctx.lineTo(x, y); started = true; } else ctx.lineTo(x, y);
      lastX = x;
    }
    if (started) {
      ctx.lineTo(lastX, zeroY); ctx.closePath();
      ctx.fillStyle = fill; ctx.fill();
    }
    ctx.beginPath(); started = false;
    for (let i = 0; i < count; i++) {
      if (arr[i] == null) continue;
      const x = xOf(i), y = yOf(sign * arr[i]);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = color; ctx.lineWidth = 1.65; ctx.lineJoin = 'round'; ctx.stroke();
  };

  renderSide(pArr, 1, c.bull, c.bullFill);
  renderSide(mArr, -1, c.bear, c.bearFill);

  for (let i = 0; i < count; i++) {
    if (!fArr[i]) continue;
    ctx.fillStyle = fArr[i] === 1 ? c.bull : c.bear;
    ctx.beginPath(); ctx.arc(xOf(i), zeroY, 3, 0, Math.PI * 2); ctx.fill();
  }
}

function renderStack(pair, forceMeasure = false) {
  if (!pair) return;
  document.getElementById('stackPairLabel').textContent = pair.symbol;
  const grid = document.getElementById('stackGrid');
  if (grid.children.length !== TIMEFRAMES.length) {
    lastStackSig = '';
    grid.innerHTML = TIMEFRAMES.map(tf => `
      <button type="button" class="stack-card" data-stacktf="${tf.key}">
        <div class="stack-head">
          <div>
            <span class="stack-tf">${tf.label}${tf.source === 'derived' ? '*' : ''}</span>
            <span class="align-badge" data-badge></span>
          </div>
          <span class="muted mono-sm" data-meta></span>
        </div>
        <div class="stack-canvas-wrap"><canvas data-mini="${tf.key}"></canvas></div>
        <div class="stack-foot">
          <span class="text-bull" data-p></span>
          <span data-sp></span>
          <span class="text-bear" data-m></span>
        </div>
      </button>`).join('');
  }

  const c = getColors();
  const nextSig = `${pair.symbol}|${state.tf}|${forceMeasure ? Date.now() : ''}|` +
    TIMEFRAMES.map(tf => {
      const d = pair.tfs[tf.key];
      return d ? `${d.lastPlus}:${d.lastMinus}:${d.lastSpread}:${d.barsSinceFlip}:${d.isMirrorSync}` : '';
    }).join(',');
  if (nextSig === lastStackSig) return;
  lastStackSig = nextSig;

  TIMEFRAMES.forEach((tf, i) => {
    const d = pair.tfs[tf.key];
    const card = grid.children[i];
    if (!d || !card) return;
    const isL = d.lastDir === 1, isS = d.lastDir === -1;
    card.classList.toggle('active', tf.key === state.tf);
    const badge = card.querySelector('[data-badge]');
    badge.className = `align-badge ${isL ? 'bull' : isS ? 'bear' : ''}`;
    badge.textContent = isL ? (d.barsSinceFlip <= 2 ? '★ LONG' : 'LONG') : isS ? (d.barsSinceFlip <= 2 ? '★ SHORT' : 'SHORT') : 'FLAT';
    card.querySelector('[data-meta]').textContent = d.isMirrorSync ? '⇄ sync' : d.barsSinceFlip < 999 ? `${d.barsSinceFlip}b` : '—';
    card.querySelector('[data-p]').textContent = `+DI ${d.lastPlus.toFixed(1)}`;
    const spEl = card.querySelector('[data-sp]');
    spEl.className = d.lastSpread >= 0 ? 'text-bull' : 'text-bear';
    spEl.textContent = `Δ ${fmtSigned(d.lastSpread, 1)}`;
    card.querySelector('[data-m]').textContent = `−DI ${d.lastMinus.toFixed(1)}`;
    const cv = card.querySelector('canvas');
    drawMiniMirror(cv, d, c, forceMeasure);
  });
}

function renderScanner() {
  document.querySelectorAll('.pill-btn').forEach(b => b.classList.toggle('active', b.dataset.scanfilter === state.scanFilter));
  const pairs = state.snapshot?.pairs || [];
  const list = pairs.filter(p => {
    if (state.scanFilter === 'aligned') return p.align.score >= 7;
    if (state.scanFilter === 'flip') return p.align.freshFlips > 0;
    if (state.scanFilter === 'bull') return p.align.bias === 'LONG';
    if (state.scanFilter === 'bear') return p.align.bias === 'SHORT';
    return true;
  }).sort((a, b) => b.align.score - a.align.score);

  document.getElementById('scannerSummary').textContent = `${list.length} / ${pairs.length} Bybit USDT perps · DMI(${state.snapshot?.dmiOpts?.len || 14})`;
  const body = document.getElementById('scannerBody');
  if (list.length === 0) {
    if (lastScannerSig !== '__empty__') {
      lastScannerSig = '__empty__';
      body.innerHTML = `<tr><td colspan="18" class="ctr muted" style="padding:20px;">No pairs match this filter.</td></tr>`;
    }
    return;
  }

  const nextHtml = list.map(p => {
    const chg = p.ticker?.price24hPcnt;
    const fr = p.ticker?.fundingRate;
    const oi4 = p.oi?.oiChg4h;
    const anom = p.anomaly || { score: 0, label: 'NORMAL' };
    const anomCls = anom.score >= 70 ? 'text-bear' : anom.score >= 45 ? 'text-warn' : 'muted';
    const cells = TIMEFRAMES.map(tf => {
      const d = p.tfs[tf.key];
      if (!d) return `<td class="ctr muted">—</td>`;
      const isL = d.lastDir === 1, isS = d.lastDir === -1;
      const fresh = d.barsSinceFlip <= 2;
      return `
        <td class="ctr" style="padding:4px 3px;">
          <button type="button" class="cell-btn ${isL ? 'bull' : isS ? 'bear' : ''} ${fresh ? 'fresh' : ''}"
            data-osym="${escHtml(p.symbol)}" data-otf="${tf.key}"
            title="${escHtml(p.symbol)} ${tf.label}: +DI ${d.lastPlus.toFixed(1)} / −DI ${d.lastMinus.toFixed(1)} (Δ ${fmtSigned(d.lastSpread, 1)})">
            ${fresh ? '★' : ''}${isL ? 'L' : isS ? 'S' : '·'}${d.isMirrorSync ? '⇄' : ''}
          </button>
        </td>`;
    }).join('');
    const alignCls = p.align.bias === 'LONG' ? 'text-bull' : p.align.bias === 'SHORT' ? 'text-bear' : 'muted';
    return `
      <tr>
        <td class="sticky-col">${escHtml(p.symbol)}</td>
        <td class="num">$${fmtPrice(p.price)}</td>
        <td class="num ${Number.isFinite(chg) ? (chg >= 0 ? 'text-bull' : 'text-bear') : 'muted'}">${Number.isFinite(chg) ? `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%` : '—'}</td>
        <td class="num ${Number.isFinite(fr) ? (fr >= 0 ? 'text-bull' : 'text-bear') : 'muted'}">${fmtFunding(fr)}</td>
        <td class="num muted">${fmtUsdCompact(p.ticker?.openInterestValue)}</td>
        <td class="num ${Number.isFinite(oi4) ? (oi4 >= 0 ? 'text-bull' : 'text-bear') : 'muted'}">${Number.isFinite(oi4) ? `${oi4 >= 0 ? '+' : ''}${oi4.toFixed(2)}%` : '—'}</td>
        ${cells}
        <td class="num ${anomCls}" title="${escHtml((anom.drivers || []).join(' · '))}">${anom.score}</td>
        <td class="num ${alignCls}"><strong>${p.align.score}/9 ${p.align.bias}</strong></td>
        <td class="ctr"><button type="button" class="rm-btn" data-rm="${escHtml(p.symbol)}" title="Remove ${escHtml(p.symbol)}">×</button></td>
      </tr>`;
  }).join('');

  if (nextHtml !== lastScannerSig) {
    lastScannerSig = nextHtml;
    body.innerHTML = nextHtml;
  }
}

function renderFootprint() {
  const sym = state.symbol || 'BTCUSDT';
  document.getElementById('fpSymbolLabel').textContent = sym;
  const fp = state.footprint;
  if (!fp || fp.symbol !== sym) return;
  const sig = `${fp.symbol}|${fp.updatedAt}`;
  if (sig === lastFpSig) return;
  lastFpSig = sig;

  // 1. Block / RPI / Basis
  const b = fp.basis || {};
  const psEl = document.getElementById('fpPerpSpot');
  psEl.textContent = b.perpSpotBps == null ? '—' : `${b.perpSpotBps >= 0 ? '+' : ''}${b.perpSpotBps.toFixed(1)} bps`;
  psEl.className = `mono-num ${b.perpSpotBps == null ? '' : b.perpSpotBps >= 0 ? 'text-bull' : 'text-bear'}`;
  const miEl = document.getElementById('fpMarkIdx');
  miEl.textContent = b.markIndexBps == null ? '—' : `${b.markIndexBps >= 0 ? '+' : ''}${b.markIndexBps.toFixed(1)} bps`;
  miEl.className = `mono-num ${b.markIndexBps == null ? '' : b.markIndexBps >= 0 ? 'text-bull' : 'text-bear'}`;
  document.getElementById('fpBasisRegime').textContent = (b.regime || 'BALANCED').replace(/_/g, ' ');

  const tf = fp.tradeFlow || {};
  document.getElementById('fpCvd').textContent = `${fmtUsdSigned(tf.cvd5m)} / ${fmtUsdSigned(tf.cvd1h)}`;
  document.getElementById('fpBlockVol').textContent = fmtUsdCompact(tf.blockVol1h);
  document.getElementById('fpRpiVol').textContent = fmtUsdCompact(tf.rpiVol1h);

  const printsEl = document.getElementById('fpPrintsFeed');
  const prints = tf.recentPrints || [];
  printsEl.innerHTML = prints.length === 0
    ? `<span class="muted mono-sm">Listening to live Bybit publicTrade… (no BT/RPI/large prints yet)</span>`
    : prints.slice(0, 12).map(p => `
      <div class="fp-row">
        <span class="fp-pill ${p.kind === 'BLOCK' ? 'high' : p.kind === 'RPI' ? 'warn' : 'info'}">${escHtml(p.kind)}</span>
        <span class="mono-sm ${p.side === 'Buy' ? 'text-bull' : 'text-bear'}"><strong>${escHtml(p.side.toUpperCase())}</strong> ${fmtUsdCompact(p.usd)}</span>
        <span class="mono-num muted">$${fmtPrice(p.price)}</span>
        <span class="mono-sm muted">${new Date(p.t).toISOString().slice(11, 19)}</span>
      </div>`).join('');

  // 2. Book Walls, Reloads & Absorption
  const ab1 = fp.absorption?.['1h'];
  const ab4 = fp.absorption?.['4h'];
  const oi = fp.oi || {};
  const ob = fp.orderbook;
  document.getElementById('fpAbs1h').textContent = ab1?.state ? `${ab1.state.replace(/_/g, ' ')} (${ab1.volRatio}×)` : `NORMAL (${ab1?.volRatio ?? 1}×)`;
  document.getElementById('fpOiVerdict').textContent = ab1?.verdict || 'NORMAL';
  const pctTxt = v => Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(1)}%` : '—';
  document.getElementById('fpOiDeltas').textContent = `${pctTxt(oi.oiChg1h)} / ${pctTxt(oi.oiChg4h)} / ${pctTxt(oi.oiChg24h)}`;
  const imb = ob?.imbalance05?.ratio;
  const imbEl = document.getElementById('fpObImb');
  imbEl.textContent = imb == null ? '—' : `${imb >= 0 ? '+' : ''}${(imb * 100).toFixed(1)}%`;
  imbEl.className = `mono-num ${imb == null ? '' : imb >= 0 ? 'text-bull' : 'text-bear'}`;
  document.getElementById('fpObSpread').textContent = ob?.spreadBps == null ? '—' : `${ob.spreadBps.toFixed(2)}`;
  document.getElementById('fpEr4h').textContent = ab4 ? `${ab4.effortResult.toFixed(2)}` : '—';

  const wallsEl = document.getElementById('fpWallsFeed');
  const wallEvents = (ob?.events || []).slice(0, 5);
  const topWalls = (ob?.walls || []).slice(0, 6);
  const rows = [
    ...wallEvents.map(e => `
      <div class="fp-row">
        <span class="fp-pill ${e.kind.startsWith('RELOAD') ? 'warn' : 'high'}">${escHtml(e.kind.replace('_', ' '))}</span>
        <span class="mono-num">$${fmtPrice(e.price)}</span>
        <span class="muted mono-sm">${fmtUsdCompact(e.executedUsd)} fill / ${fmtUsdCompact(e.curUsd)} left</span>
      </div>`),
    ...topWalls.map(w => `
      <div class="fp-row">
        <span class="fp-pill ${w.side === 'BID' ? 'bull' : 'high'}">${escHtml(w.side)} ${w.mult}×</span>
        <span class="mono-num">$${fmtPrice(w.price)} <span class="muted">(${w.distPct >= 0 ? '+' : ''}${w.distPct}%)</span></span>
        <span class="mono-num">${fmtUsdCompact(w.usd)}</span>
      </div>`)
  ];
  wallsEl.innerHTML = rows.length ? rows.join('') : `<span class="muted mono-sm">Waiting for L2 orderbook snapshot…</span>`;

  // 3. Liquidations & Estimated Clusters
  const liq = fp.liquidations || {};
  document.getElementById('fpLongLiq').textContent = fmtUsdCompact(liq.longLiq1h);
  document.getElementById('fpShortLiq').textContent = fmtUsdCompact(liq.shortLiq1h);
  document.getElementById('fpLiqRegime').textContent = (liq.dominant || 'QUIET').replace(/_/g, ' ');
  document.getElementById('fpLsRatio').textContent = fp.lsRatio
    ? `${(fp.lsRatio.buyRatio * 100).toFixed(1)}L / ${(fp.lsRatio.sellRatio * 100).toFixed(1)}S`
    : '—';

  const clEl = document.getElementById('fpClustersList');
  const zones = fp.liqClusters?.zones || [];
  clEl.innerHTML = zones.length === 0
    ? `<span class="muted mono-sm">Insufficient 1h history for cluster estimate.</span>`
    : zones.map(z => {
      const isShort = z.side === 'SHORT_LIQ';
      return `
        <div class="fp-cluster-row">
          <span class="mono-num ${isShort ? 'text-bull' : 'text-bear'}">$${fmtPrice(z.price)}</span>
          <span class="mono-sm muted">${z.pct >= 0 ? '+' : ''}${z.pct}%</span>
          <div class="fp-cluster-track"><div class="fp-cluster-fill ${isShort ? 'short' : 'long'}" style="width:${Math.max(8, Math.round(z.intensity * 100))}%"></div></div>
          <span class="mono-num" style="text-align:right;">${fmtUsdCompact(z.estUsd)}</span>
        </div>`;
    }).join('');

  const liqFeedEl = document.getElementById('fpLiqFeed');
  const recentLiq = liq.recent || [];
  liqFeedEl.innerHTML = recentLiq.length === 0
    ? `<span class="muted mono-sm">Listening to allLiquidation stream…</span>`
    : recentLiq.slice(0, 8).map(e => `
      <div class="fp-row">
        <span class="fp-pill ${e.liqSide === 'LONG' ? 'high' : 'bull'}">${escHtml(e.liqSide)} LIQ</span>
        <span class="mono-num">${fmtUsdCompact(e.usd)} @ $${fmtPrice(e.price)}</span>
        <span class="mono-sm muted">${new Date(e.t).toISOString().slice(11, 19)}</span>
      </div>`).join('');

  // 4. Anomalies & Official Announcements
  const an = fp.anomaly || { score: 0, label: 'NORMAL', drivers: [] };
  const scEl = document.getElementById('fpAnomalyScore');
  scEl.textContent = an.score;
  scEl.className = `fp-score mono-num ${an.score >= 70 ? 'text-bear' : an.score >= 45 ? 'text-warn' : ''}`;
  document.getElementById('fpAnomalyLabel').innerHTML = `<strong>${escHtml((an.label || 'NORMAL').replace(/_/g, ' '))}</strong>`;
  document.getElementById('fpAnomalyDrivers').textContent = (an.drivers && an.drivers.length) ? an.drivers.join(' · ') : 'No unusual activity detected';

  const newsEl = document.getElementById('fpNewsFeed');
  const news = fp.announcements || state.snapshot?.announcements || [];
  newsEl.innerHTML = news.length === 0
    ? `<span class="muted mono-sm">No official announcements loaded yet.</span>`
    : news.slice(0, 10).map(n => `
      <a class="fp-row fp-row-link" href="${escHtml(safeUrl(n.url))}" target="_blank" rel="noopener noreferrer">
        <div style="display:flex;align-items:center;justify-content:space-between;width:100%;gap:6px;">
          <span class="fp-pill ${escHtml(n.severity || 'info')}">${escHtml(n.catalystTag || 'NOTICE')}</span>
          <span class="mono-sm muted">${new Date(n.ts).toISOString().slice(0, 16).replace('T', ' ')}</span>
        </div>
        <div>${escHtml(n.title)}</div>
      </a>`).join('');
}

function renderAlerts() {
  const tfSel = document.getElementById('alertTfFilter');
  if (tfSel.options.length <= 1) {
    TIMEFRAMES.forEach(tf => {
      const opt = document.createElement('option');
      opt.value = tf.key; opt.textContent = tf.label;
      tfSel.appendChild(opt);
    });
  }
  const all = state.snapshot?.alerts || [];
  const filtered = all.filter(a => {
    if (state.alertTfFilter !== 'all' && a.tf !== state.alertTfFilter) return false;
    if (state.alertSideFilter !== 'all' && a.dir !== state.alertSideFilter) return false;
    return true;
  });
  document.getElementById('alertFilterCount').textContent = `${filtered.length} flip signal${filtered.length === 1 ? '' : 's'}`;
  const body = document.getElementById('alertsBody');
  if (filtered.length === 0) {
    if (lastAlertsSig !== '__empty__') {
      lastAlertsSig = '__empty__';
      body.innerHTML = `<tr><td colspan="9" class="ctr muted" style="padding:20px;">No signals match the active filters.</td></tr>`;
    }
    return;
  }
  const nextHtml = filtered.slice(0, 80).map(a => {
    const isL = a.dir === 'LONG';
    return `
      <tr data-asym="${escHtml(a.symbol)}" data-atf="${escHtml(a.tf)}" style="cursor:pointer;">
        <td class="muted mono-sm">${fmtTimeFull(a.t)}</td>
        <td class="mono-sm"><strong>${escHtml(a.symbol)}</strong></td>
        <td class="ctr"><span class="meta-chip mono-sm">${escHtml(a.tf)}</span></td>
        <td class="${isL ? 'text-bull' : 'text-bear'} mono-sm"><strong>${isL ? '▲ LONG' : '▼ SHORT'}</strong></td>
        <td class="num text-bull">${a.plus.toFixed(1)}</td>
        <td class="num text-bear">${a.minus.toFixed(1)}</td>
        <td class="num ${isL ? 'text-bull' : 'text-bear'}">${fmtSigned(a.spread, 1)}</td>
        <td class="num">$${fmtPrice(a.price)}</td>
        <td class="ctr muted mono-sm">${a.confirm ? 'closed' : 'live'}${a.mirrorSync ? ' ⇄' : ''}</td>
      </tr>`;
  }).join('');
  if (nextHtml !== lastAlertsSig) {
    lastAlertsSig = nextHtml;
    body.innerHTML = nextHtml;
  }
}

function renderAll(forceMeasure = false) {
  renderHeaderStatus();
  renderTabs();
  renderPairStrip();
  const pair = activePair();
  if (state.tab === 'chart') {
    renderMTFStrip(pair);
    renderSnapshot(pair);
    renderChartArea(forceMeasure);
  } else if (state.tab === 'stack') {
    renderMTFStrip(pair);
    renderStack(pair, forceMeasure);
  } else if (state.tab === 'scanner') {
    renderScanner();
  } else if (state.tab === 'footprint') {
    renderFootprint();
  } else if (state.tab === 'alerts') {
    renderAlerts();
  }
  document.getElementById('lastUpdateText').textContent = `UTC ${new Date().toISOString().slice(11, 19)} · DMI(${state.snapshot?.dmiOpts?.len || 14})`;
}

// ── Crosshair Hover (rAF-throttled + cached rect for zero reflow lag) ──
function bindHover(id) {
  const cv = document.getElementById(id);
  const updateRect = () => measureCanvas(cv);
  const move = e => {
    const data = state.candles;
    if (!data?.bars?.length) return;
    let m = canvasMetrics.get(cv);
    if (!m) m = updateRect();
    const cx = e.touches ? e.touches[0].clientX : e.clientX;
    const x = cx - m.left;
    const padL = 8, padR = 76;
    const ratio = (x - padL) / Math.max(1, m.w - padL - padR);
    const total = data.bars.length;
    const count = Math.min(state.barsCount, total);
    const start = total - count;
    const nextIdx = ratio < 0 || ratio > 1 ? -1 : Math.min(total - 1, Math.max(start, start + Math.floor(ratio * count)));
    if (nextIdx === state.hoverIdx) return;
    state.hoverIdx = nextIdx;
    scheduleChartDraw();
  };
  cv.addEventListener('pointerenter', updateRect, { passive: true });
  cv.addEventListener('touchstart', updateRect, { passive: true });
  cv.addEventListener('mousemove', move, { passive: true });
  cv.addEventListener('touchmove', move, { passive: true });
  cv.addEventListener('mouseleave', () => {
    if (state.hoverIdx === -1) return;
    state.hoverIdx = -1;
    scheduleChartDraw();
  }, { passive: true });
}

// ── Polling & Event Delegation ──
function syncFootprintPolling() {
  if (footprintPollTimer) {
    clearInterval(footprintPollTimer);
    footprintPollTimer = null;
  }
  if (state.tab === 'footprint') {
    lastFpSig = '';
    fetchFootprint();
    footprintPollTimer = setInterval(() => {
      if (state.tab === 'footprint' && !document.hidden) fetchFootprint();
    }, 10000);
  }
}

function syncThemeMeta(theme) {
  const meta = document.getElementById('metaThemeColor');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#dfe5ec' : '#0b0e13');
}

function bindEvents() {
  // Tabs
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (state.tab === btn.dataset.tab) return;
      state.tab = btn.dataset.tab;
      clearCanvasMetrics();
      lastStackSig = '';
      syncFootprintPolling();
      renderAll(true);
    });
  });

  // Delegated click: Pair strip
  document.getElementById('pairStrip').addEventListener('click', e => {
    const btn = e.target.closest('button[data-sym]');
    if (!btn || btn.dataset.sym === state.symbol) return;
    state.symbol = btn.dataset.sym;
    state.hoverIdx = -1;
    lastStackSig = '';
    lastFpSig = '';
    fetchCandles();
    if (state.tab === 'footprint') fetchFootprint();
    renderAll();
  });

  // Delegated click: 9-TF mini grid
  document.getElementById('tfGrid').addEventListener('click', e => {
    const btn = e.target.closest('button[data-tf]');
    if (!btn || btn.dataset.tf === state.tf) return;
    state.tf = btn.dataset.tf;
    state.hoverIdx = -1;
    fetchCandles();
    renderAll();
  });

  // Delegated click: 9-TF stack
  document.getElementById('stackGrid').addEventListener('click', e => {
    const btn = e.target.closest('button[data-stacktf]');
    if (!btn) return;
    state.tf = btn.dataset.stacktf;
    state.tab = 'chart';
    state.hoverIdx = -1;
    clearCanvasMetrics();
    fetchCandles();
    renderAll(true);
  });

  // Delegated click: Scanner cells & remove
  document.getElementById('scannerBody').addEventListener('click', async e => {
    const cell = e.target.closest('button[data-osym]');
    if (cell) {
      state.symbol = cell.dataset.osym;
      state.tf = cell.dataset.otf;
      state.tab = 'chart';
      state.hoverIdx = -1;
      clearCanvasMetrics();
      fetchCandles();
      renderAll(true);
      return;
    }
    const rm = e.target.closest('button[data-rm]');
    if (rm) {
      await fetch(`/api/symbols/${encodeURIComponent(rm.dataset.rm)}`, { method: 'DELETE' });
    }
  });

  // Delegated click: Alerts table
  document.getElementById('alertsBody').addEventListener('click', e => {
    const tr = e.target.closest('tr[data-asym]');
    if (!tr) return;
    state.symbol = tr.dataset.asym;
    state.tf = tr.dataset.atf;
    state.tab = 'chart';
    state.hoverIdx = -1;
    clearCanvasMetrics();
    fetchCandles();
    renderAll(true);
  });

  document.getElementById('fpRefreshBtn').addEventListener('click', () => {
    lastFpSig = '';
    fetchFootprint();
  });

  document.getElementById('themeToggleBtn').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('dmi_theme', next);
    syncThemeMeta(next);
    invalidatePalette();
    lastStackSig = '';
    renderAll(true);
  });

  document.getElementById('mobileSettingsBtn').addEventListener('click', () => {
    document.getElementById('paramsBar').classList.toggle('open');
  });

  document.getElementById('retryBtn').addEventListener('click', async () => {
    await fetch('/api/retry', { method: 'POST' });
    setTimeout(fetchState, 1500);
  });

  document.getElementById('dmiLenInput').addEventListener('input', e => {
    document.getElementById('dmiLenVal').textContent = e.target.value;
  });
  document.getElementById('dmiLenInput').addEventListener('change', e => {
    pushConfig({ len: Number(e.target.value) });
  });
  document.getElementById('thresholdSelect').addEventListener('change', e => {
    pushConfig({ threshold: Number(e.target.value) });
  });
  document.getElementById('ruleSelect').addEventListener('change', e => {
    pushConfig({ rule: e.target.value });
  });

  document.getElementById('modeMirrorBtn').addEventListener('click', () => { state.chartMode = 'mirror'; scheduleChartDraw(); });
  document.getElementById('modeOverlayBtn').addEventListener('click', () => { state.chartMode = 'overlay'; scheduleChartDraw(); });
  document.getElementById('barsCountSelect').addEventListener('change', e => { state.barsCount = Number(e.target.value); state.hoverIdx = -1; scheduleChartDraw(); });
  document.getElementById('showSpreadChk').addEventListener('change', e => { state.showSpread = e.target.checked; scheduleChartDraw(); });

  document.querySelectorAll('.pill-btn').forEach(b => {
    b.addEventListener('click', () => { state.scanFilter = b.dataset.scanfilter; renderScanner(); });
  });
  document.getElementById('alertTfFilter').addEventListener('change', e => { state.alertTfFilter = e.target.value; renderAlerts(); });
  document.getElementById('alertSideFilter').addEventListener('change', e => { state.alertSideFilter = e.target.value; renderAlerts(); });

  document.getElementById('addSymbolForm').addEventListener('submit', async e => {
    e.preventDefault();
    const input = document.getElementById('addSymbolInput');
    const sym = input.value.trim().toUpperCase();
    if (!sym) return;
    input.disabled = true;
    try {
      const res = await fetch('/api/symbols', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ symbol: sym })
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || `Could not add ${sym}`);
      } else {
        input.value = '';
        state.symbol = data.pair.symbol;
        lastStackSig = '';
        lastFpSig = '';
        fetchCandles();
        if (state.tab === 'footprint') fetchFootprint();
      }
    } finally {
      input.disabled = false;
      input.focus();
    }
  });

  bindHover('priceCanvas');
  bindHover('dmiCanvas');

  window.addEventListener('resize', () => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      clearCanvasMetrics();
      if (state.tab === 'chart') renderChartArea(true);
      else if (state.tab === 'stack') renderStack(activePair(), true);
    });
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && dirtyAll) {
      dirtyAll = false;
      renderAll();
      if (state.tab === 'chart') fetchCandles();
      if (state.tab === 'footprint') fetchFootprint();
    }
  });
}

// ── Boot ──
const savedTheme = localStorage.getItem('dmi_theme');
const initialTheme = savedTheme === 'light' || savedTheme === 'dark' ? savedTheme : 'dark';
document.documentElement.setAttribute('data-theme', initialTheme);
syncThemeMeta(initialTheme);
invalidatePalette();
bindEvents();
fetchState().catch(err => console.error('Initial state fetch failed:', err));
connectWS();

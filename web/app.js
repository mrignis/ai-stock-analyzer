// Stock Analyzer — website (served by the Cloudflare Worker as a static asset).
// Talks to the same worker API as the Chrome extension: /research, /history,
// /price, /analyze, /chat, /market, /market-news. No build step, no deps.
'use strict';

const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (v, d = 2) => v == null || isNaN(v) ? '—' : Number(v).toLocaleString('uk-UA', { minimumFractionDigits: d, maximumFractionDigits: d });
const smart = v => v == null || isNaN(v) ? '—' : fmt(v, Math.abs(v) >= 1000 ? 0 : Math.abs(v) >= 1 ? 2 : 4);
const sign = v => (v > 0 ? '+' : v < 0 ? '−' : '') + fmt(Math.abs(v));
const cls = v => v > 0 ? 'up' : v < 0 ? 'down' : '';
const big = v => v == null ? '—' : v >= 1e9 ? fmt(v / 1e9) + ' млрд' : v >= 1e6 ? fmt(v / 1e6) + ' млн' : v >= 1e3 ? fmt(v / 1e3, 1) + ' тис' : String(v);
const CUR = { USD: '$', CAD: 'C$', EUR: '€', GBP: '£' };
const money = (v, cur) => (cur && cur !== 'USD' ? smart(v) + ' ' + cur : '$' + smart(v));

const store = {
  get(k, d) { try { const v = localStorage.getItem('web:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('web:' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const INDICES = [['^GSPC', 'S&P 500'], ['^IXIC', 'Nasdaq'], ['^DJI', 'Dow Jones'], ['^GSPTSE', 'S&P/TSX (Канада)'], ['BTC', 'Bitcoin'], ['GC=F', 'Золото, $/унція']];
const DEFAULT_WATCH = ['SNDK', 'GLW', 'ENB.TO', 'MSFT', 'NVDA', 'QQQ', 'TD.TO', 'BTC'];
let watch = store.get('watch', DEFAULT_WATCH);
let ticker = '', lastTicker = '', period = '1d', loadSeq = 0;
let chatHistory = [];

async function api(path, opts) {
  const r = await fetch(path, opts);
  const txt = await r.text();
  let d; try { d = JSON.parse(txt); } catch { throw new Error('Сервер тимчасово недоступний'); }
  if (!r.ok || (d && d.error)) throw new Error((d && d.error) || ('HTTP ' + r.status));
  return d;
}

// ── Theme ───────────────────────────────────────────────────────────────────
function applyTheme(t) { document.documentElement.dataset.theme = t; store.set('theme', t); }
applyTheme(store.get('theme', matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
$('#theme-btn').onclick = () => { applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'); if (lastChart) drawChart(lastChart); };

// ── Sparkline ───────────────────────────────────────────────────────────────
function spark(vals, up) {
  vals = (vals || []).filter(v => v != null);
  if (vals.length < 2) return '<svg viewBox="0 0 56 28"></svg>';
  const mn = Math.min(...vals), mx = Math.max(...vals), r = mx - mn || 1;
  const pts = vals.map((v, i) => (i / (vals.length - 1) * 56).toFixed(1) + ',' + (26 - (v - mn) / r * 24).toFixed(1)).join(' ');
  return `<svg viewBox="0 0 56 28" preserveAspectRatio="none"><polyline points="${pts}" fill="none" stroke="var(--${up ? 'up' : 'down'})" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
}

// ── Ticker strip (watchlist) ─────────────────────────────────────────────────
const stripCache = {};
async function stripItem(t) {
  if (stripCache[t] && Date.now() - stripCache[t].at < 60000) return stripCache[t];
  const [p, h] = await Promise.all([
    api('/price?ticker=' + encodeURIComponent(t)).catch(() => null),
    api('/history?ticker=' + encodeURIComponent(t) + '&range=1d&interval=15m').catch(() => null),
  ]);
  const it = { at: Date.now(), p, closes: h ? h.bars.map(b => b.c) : [] };
  stripCache[t] = it; return it;
}
function renderStrip() {
  const el = $('#strip');
  el.innerHTML = watch.map(t => `<button class="tk${t === ticker ? ' on' : ''}" data-t="${esc(t)}"><b>${esc(t)}</b><span class="p skel">0000</span><span class="c skel">+0.00%</span></button>`).join('')
    || '<span class="muted small">Список порожній: додай акції зірочкою ☆.</span>';
  el.querySelectorAll('.tk').forEach(b => {
    b.onclick = () => go(b.dataset.t);
    stripItem(b.dataset.t).then(it => {
      const p = it.p || {}; const dp = p.dp != null ? p.dp : (p.pc ? (p.c - p.pc) / p.pc * 100 : null);
      b.querySelector('.p').className = 'p'; b.querySelector('.p').textContent = p.c ? money(p.c, p.cur) : '—';
      const c = b.querySelector('.c'); c.className = 'c ' + cls(dp); c.textContent = dp == null ? '' : (dp >= 0 ? '▲ ' : '▼ ') + fmt(Math.abs(dp)) + '%';
      b.insertAdjacentHTML('beforeend', spark(it.closes, (dp || 0) >= 0));
    });
  });
}

// ── Routing ─────────────────────────────────────────────────────────────────
function go(t) { location.hash = t ? '#/' + encodeURIComponent(t.toUpperCase()) : '#/'; }
const PAGES = ['home', 'stock', 'watchlist', 'portfolio', 'compare', 'history'];
function showPage(id) {
  PAGES.forEach(p => { $('#' + p).hidden = p !== id; });
  document.querySelectorAll('#nav a').forEach(a => a.classList.toggle('on', a.dataset.r === id));
  if (id !== 'stock') { ticker = ''; renderStrip(); window.scrollTo({ top: 0 }); }
}
function route() {
  const raw = decodeURIComponent((location.hash.match(/^#\/(.+)/) || [])[1] || '');
  const page = { watchlist: showWatchlist, portfolio: showPortfolio, compare: showCompare, history: showHistory }[raw.split('/')[0]];
  if (page) page(raw.split('/').slice(1).join('/'));
  else if (raw) showStock(raw.toUpperCase());
  else showHome();
}
window.addEventListener('hashchange', route);
$('#logo').onclick = e => { e.preventDefault(); go(''); };
$('#search-form').onsubmit = e => { e.preventDefault(); const v = $('#search').value.trim(); if (v) { go(v); $('#search').blur(); } };

// ── Home: market overview ────────────────────────────────────────────────────
async function showHome() {
  document.title = 'Stock Analyzer'; showPage('home');
  // Real index levels (Yahoo ^ symbols), not the ETF prices.
  $('#market-grid').innerHTML = INDICES.map(([t, n]) =>
    `<button class="mcard" data-t="${esc(t)}"><div class="n">${esc(n)}</div><div class="v skel">00000</div><div class="c"></div></button>`).join('');
  $('#market-grid').querySelectorAll('.mcard').forEach(b => {
    b.onclick = () => go(b.dataset.t);
    stripItem(b.dataset.t).then(it => {
      const p = it.p || {}; const dp = p.dp != null ? p.dp : (p.pc ? (p.c - p.pc) / p.pc * 100 : null);
      const v = b.querySelector('.v'); v.className = 'v'; v.textContent = p.c ? fmt(p.c, p.c > 1000 ? 0 : 2) : '—';
      const c = b.querySelector('.c'); c.className = 'c ' + cls(dp);
      c.innerHTML = dp == null ? '' : `${dp >= 0 ? '▲' : '▼'} ${fmt(Math.abs(dp))}%`;
      b.insertAdjacentHTML('beforeend', spark(it.closes, (dp || 0) >= 0).replace('<svg ', '<svg style="width:100%;height:34px;margin-top:6px" '));
    });
  });
  api('/market-news').then(n => { $('#market-news').innerHTML = newsHtml(n); }).catch(() => { $('#market-news').innerHTML = '<li class="muted">Немає новин.</li>'; });
  const hw = $('#home-watch');
  hw.innerHTML = watch.map(t => `<div class="row" data-t="${esc(t)}"><b>${esc(t)}</b><span class="p">…</span><span class="c"></span></div>`).join('');
  hw.querySelectorAll('.row').forEach(r => {
    r.onclick = () => go(r.dataset.t);
    stripItem(r.dataset.t).then(it => {
      const p = it.p || {}; const dp = p.dp != null ? p.dp : null;
      r.querySelector('.p').textContent = p.c ? money(p.c, p.cur) : '—';
      const c = r.querySelector('.c'); c.className = 'c ' + cls(dp); c.textContent = dp == null ? '' : (dp >= 0 ? '+' : '') + fmt(dp) + '%';
    });
  });
}

function newsHtml(list) {
  if (!list || !list.length) return '<li class="muted">Свіжих новин немає.</li>';
  return list.map(n => {
    const d = n.date || (n.datetime ? new Date(n.datetime * 1000).toISOString().slice(0, 10) : '');
    return `<li><a href="${esc(n.url)}" target="_blank" rel="noopener">${esc(n.headline)}</a><div class="src">${esc(n.source)}${d ? ' · ' + esc(relDate(d, n.datetime)) : ''}</div></li>`;
  }).join('');
}
function relDate(d, ts) {
  if (!ts) return d; const h = (Date.now() / 1000 - ts) / 3600;
  return h < 1 ? 'щойно' : h < 24 ? Math.round(h) + ' год тому' : h < 48 ? 'вчора' : new Date(ts * 1000).toLocaleDateString('uk-UA', { day: 'numeric', month: 'short' });
}

// ── Stock page ───────────────────────────────────────────────────────────────
let research = null, yearBars = null, dayBars = null;
async function showStock(t) {
  const seq = ++loadSeq; ticker = t; lastTicker = t; period = '1d'; research = null; yearBars = null; dayBars = null;
  document.title = t + ' · Stock Analyzer';
  showPage('stock'); renderStrip(); updateFollow(); addHistory(t);
  $('#q-sub').textContent = t; $('#q-name').innerHTML = '<span class="skel">Завантаження компанії</span>';
  $('#q-price').innerHTML = '<span class="skel">000.00</span>'; $('#q-chg').textContent = ''; $('#q-time').textContent = '';
  $('#stats').innerHTML = ''; $('#an-body').innerHTML = '<span class="muted">Завантаження…</span>'; $('#news').innerHTML = '<li class="muted">Завантаження…</li>';
  $('#ev-card').hidden = true; $('#ai-body').innerHTML = '<span class="muted">Готую AI-аналіз (до 20 секунд)…</span>'; $('#ai-note').textContent = '';
  document.querySelectorAll('#periods button').forEach(b => b.classList.toggle('on', b.dataset.p === '1d'));
  window.scrollTo({ top: 0 });

  loadChart(t, '1d', seq);
  api('/history?ticker=' + encodeURIComponent(t) + '&range=1y&interval=1d').then(h => { if (seq === loadSeq) { yearBars = h.bars; renderStats(); } }).catch(() => {});
  api('/research?ticker=' + encodeURIComponent(t)).then(r => {
    if (seq !== loadSeq) return; research = r; renderQuote(); renderStats(); renderAnalysts(r.analysts); renderEvents(r.calendar);
    if (lastChart && lastChart.p === '1d' && lastChart.t === t) drawChart(lastChart); // add the prev-close line
    $('#news').innerHTML = newsHtml(r.news);
  }).catch(e => {
    if (seq !== loadSeq) return;
    $('#q-name').textContent = 'Не знайдено'; $('#q-price').textContent = '—';
    $('#an-body').textContent = ''; $('#news').innerHTML = '';
    $('#chart').innerHTML = `<div class="chart-msg muted">Тікер «${esc(t)}» не знайдено. Перевір символ (напр. ENB.TO для Торонто).</div>`;
  });
  runAnalysis(t, seq);
}

function renderQuote() {
  const p = research.price || {}; const a = research.analysts || {};
  const name = p.name || (aiData && aiData._name) || research.ticker;
  $('#q-name').textContent = name;
  $('#q-sub').textContent = (p.sym || research.ticker) + (p.cur ? ' · ' + p.cur : '');
  $('#q-price').textContent = p.c ? money(p.c, p.cur) : '—';
  const d = p.c && p.pc ? p.c - p.pc : null, dp = p.dp;
  $('#q-chg').className = 'q-chg ' + cls(d);
  $('#q-chg').textContent = d == null ? '' : sign(d) + ' (' + (dp >= 0 ? '+' : '') + fmt(dp) + '%) сьогодні';
  $('#q-time').textContent = 'Оновлено ' + new Date(research.time).toLocaleString('uk-UA', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });
  document.title = (p.sym || research.ticker) + ' ' + (p.c ? smart(p.c) : '') + ' · Stock Analyzer';
}

function renderStats() {
  if (!research) return;
  const p = research.price || {}, cal = research.calendar || {};
  const db = dayBars || [];
  const open = db.length ? db[0].o : null;
  const hi = db.length ? Math.max(...db.map(b => b.h).filter(v => v != null)) : null;
  const lo = db.length ? Math.min(...db.map(b => b.l).filter(v => v != null)) : null;
  const vol = db.length ? db.reduce((s, b) => s + (b.v || 0), 0) : null;
  const yb = yearBars || [];
  const y = yb.map(b => b.c).filter(v => v != null);
  const yHi = yb.length ? Math.max(...yb.map(b => b.h).filter(v => v != null)) : null;
  const yLo = yb.length ? Math.min(...yb.map(b => b.l).filter(v => v != null)) : null;
  const m1 = y.length > 22 && p.c ? (p.c / y[y.length - 22] - 1) * 100 : null;
  const y1 = y.length > 200 && p.c ? (p.c / y[0] - 1) * 100 : null;
  const rows = [
    ['Попереднє закриття', smart(p.pc)], ['Відкриття', smart(open)], ['Макс. за день', smart(hi)],
    ['Мін. за день', smart(lo)], ['52 тижні макс.', smart(yHi)], ['52 тижні мін.', smart(yLo)],
    ['Обсяг', big(vol)], ['Зміна за місяць', m1 == null ? '—' : `<span class="${cls(m1)}">${m1 >= 0 ? '+' : ''}${fmt(m1)}%</span>`],
    ['Зміна за рік', y1 == null ? '—' : `<span class="${cls(y1)}">${y1 >= 0 ? '+' : ''}${fmt(y1)}%</span>`],
  ];
  if (cal.dividendYield != null) rows.push(['Дивіденди', fmt(cal.dividendYield * 100) + '%']);
  if (cal.earningsDate) rows.push(['Наступний звіт', new Date(cal.earningsDate * 1000).toLocaleDateString('uk-UA', { day: 'numeric', month: 'short', year: 'numeric' })]);
  if (cal.epsEstimate != null) rows.push(['Прогноз EPS', fmt(cal.epsEstimate)]);
  while (rows.length % 3) rows.push(['', '']);
  $('#stats').innerHTML = rows.map(([k, v]) => `<div><span class="muted">${k}</span><b>${v}</b></div>`).join('');
}

// ── Chart ───────────────────────────────────────────────────────────────────
const PERIODS = { '1d': ['1d', '5m'], '5d': ['5d', '30m'], '1mo': ['1mo', '1d'], '6mo': ['6mo', '1d'], ytd: ['ytd', '1d'], '1y': ['1y', '1d'], '5y': ['5y', '1wk'], max: ['max', '1mo'] };
let lastChart = null;
document.querySelectorAll('#periods button').forEach(b => b.onclick = () => {
  period = b.dataset.p; document.querySelectorAll('#periods button').forEach(x => x.classList.toggle('on', x === b));
  loadChart(ticker, period, loadSeq);
});
async function loadChart(t, p, seq) {
  const [range, interval] = PERIODS[p];
  $('#chart').innerHTML = '<div class="chart-msg muted">Завантаження графіка…</div>';
  try {
    const h = await api(`/history?ticker=${encodeURIComponent(t)}&range=${range}&interval=${interval}`);
    if (seq !== loadSeq || p !== period) return;
    if (p === '1d') { dayBars = h.bars; renderStats(); }
    lastChart = { bars: h.bars, p, t, tz: h.timezone, cur: h.currency };
    drawChart(lastChart);
  } catch {
    if (seq === loadSeq) $('#chart').innerHTML = '<div class="chart-msg muted">Немає даних графіка.</div>';
  }
}
function drawChart({ bars, p, tz, cur }) {
  const el = $('#chart');
  bars = bars.filter(b => b.c != null);
  if (bars.length < 2) { el.innerHTML = '<div class="chart-msg muted">Немає даних графіка.</div>'; return; }
  const W = el.clientWidth || 700, H = el.clientHeight || 320, L = 8, R = 62, T = 10, B = 26;
  const pc = p === '1d' && research && research.price ? research.price.pc : null;
  const vals = bars.map(b => b.c).concat(pc ? [pc] : []);
  let mn = Math.min(...vals), mx = Math.max(...vals); const pad = (mx - mn) * 0.08 || mx * 0.01; mn -= pad; mx += pad;
  const x = i => L + i / (bars.length - 1) * (W - L - R);
  const y = v => T + (1 - (v - mn) / (mx - mn)) * (H - T - B);
  const first = pc || bars[0].c, last = bars[bars.length - 1].c, up = last >= first;
  const col = up ? 'var(--up)' : 'var(--down)';
  const line = bars.map((b, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(b.c).toFixed(1)).join('');
  const area = line + `L${x(bars.length - 1).toFixed(1)} ${H - B}L${L} ${H - B}Z`;
  const ticks = 4, grid = [];
  for (let i = 0; i <= ticks; i++) { const v = mn + (mx - mn) * i / ticks; grid.push(`<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${W - R + 8}" y="${y(v) + 4}">${smart(v)}</text>`); }
  const intraday = p === '1d' || p === '5d';
  const tfmt = iso => { const d = new Date(iso); const o = intraday ? (p === '1d' ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : (p === '5y' || p === 'max' ? { month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' }); try { return d.toLocaleString('uk-UA', { ...o, timeZone: tz || undefined }); } catch { return d.toLocaleString('uk-UA', o); } };
  const xl = []; const n = Math.min(5, bars.length);
  for (let i = 0; i < n; i++) { const k = Math.round(i * (bars.length - 1) / (n - 1)); xl.push(`<text x="${x(k)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}">${esc(tfmt(bars[k].t).replace(/ р\.$/, ''))}</text>`); }
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <defs><linearGradient id="gfill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${up ? 'var(--up)' : 'var(--down)'}" stop-opacity=".22"/><stop offset="1" stop-color="${up ? 'var(--up)' : 'var(--down)'}" stop-opacity="0"/></linearGradient></defs>
    <g class="grid">${grid.map(g => g.replace(/<text.*$/, '')).join('')}</g>
    <g class="axis">${grid.map(g => (g.match(/<text.*$/) || [''])[0]).join('')}${xl.join('')}</g>
    ${pc ? `<line x1="${L}" x2="${W - R}" y1="${y(pc)}" y2="${y(pc)}" stroke="var(--muted)" stroke-dasharray="3 4"/><text x="${W - R - 4}" y="${y(pc) - 6}" text-anchor="end" style="fill:var(--muted);font:11px var(--mono)">Закр. ${smart(pc)}</text>` : ''}
    <path d="${area}" fill="url(#gfill)"/>
    <path d="${line}" fill="none" stroke="${col}" stroke-width="2" stroke-linejoin="round"/>
    <g id="hover" style="display:none"><line id="hx" y1="${T}" y2="${H - B}" stroke="var(--muted)" stroke-dasharray="2 3"/><circle id="hd" r="4.5" fill="${col}" stroke="var(--card)" stroke-width="2"/></g>
  </svg><div class="tip" id="tip" style="display:none"></div>`;
  const svg = el.querySelector('svg'), hv = el.querySelector('#hover'), tip = el.querySelector('#tip');
  const move = ev => {
    const r = svg.getBoundingClientRect(); const px = ((ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left) / r.width * W;
    const i = Math.max(0, Math.min(bars.length - 1, Math.round((px - L) / (W - L - R) * (bars.length - 1))));
    const b = bars[i]; hv.style.display = ''; el.querySelector('#hx').setAttribute('x1', x(i)); el.querySelector('#hx').setAttribute('x2', x(i));
    el.querySelector('#hd').setAttribute('cx', x(i)); el.querySelector('#hd').setAttribute('cy', y(b.c));
    const ch = (b.c / first - 1) * 100;
    tip.style.display = ''; tip.style.left = Math.max(60, Math.min(r.width - 60, x(i) / W * r.width)) + 'px';
    tip.innerHTML = `<b>${money(b.c, cur)}</b> <span class="${cls(ch)}">${ch >= 0 ? '+' : ''}${fmt(ch)}%</span><br><span class="muted">${esc(tfmt(b.t))}</span>`;
  };
  svg.onmousemove = move; svg.ontouchmove = move;
  svg.onmouseleave = () => { hv.style.display = 'none'; tip.style.display = 'none'; };
}
let rsz; window.addEventListener('resize', () => { clearTimeout(rsz); rsz = setTimeout(() => lastChart && !$('#stock').hidden && drawChart(lastChart), 150); });

// ── Analysts ────────────────────────────────────────────────────────────────
const REC = { strong_buy: 'Активно купувати', buy: 'Купувати', hold: 'Тримати', underperform: 'Гірше за ринок', sell: 'Продавати', strong_sell: 'Активно продавати' };
const ACT = { up: '↑ підвищив до', down: '↓ знизив до', init: '★ почав покриття:', main: 'підтвердив', reit: 'підтвердив' };
function renderAnalysts(a) {
  const el = $('#an-body');
  const rc = a && a.recommendation;
  if (!rc && !(a && a.priceTarget)) { el.innerHTML = '<span class="muted">Аналітики цей інструмент не покривають (ETF, крипто або мала компанія).</span>'; return; }
  let h = '';
  if (rc) {
    const T = rc.total, buy = rc.strongBuy + rc.buy, sell = rc.sell + rc.strongSell;
    const key = a.consensus && a.consensus.key ? REC[a.consensus.key] || a.consensus.key : (buy / T > 0.6 ? 'Купувати' : sell / T > 0.4 ? 'Продавати' : 'Тримати');
    const kc = buy / T > 0.6 ? 'up' : sell / T > 0.4 ? 'down' : '';
    h += `<div class="rec-top"><span class="rec-key ${kc}">${esc(key)}</span><span class="muted small">${T} аналітиків</span></div>
      <div class="bar">${[[rc.strongBuy, '#16a34a'], [rc.buy, 'var(--up)'], [rc.hold, 'var(--warn)'], [rc.sell, '#f97316'], [rc.strongSell, 'var(--down)']].map(([n, c]) => n ? `<span style="width:${n / T * 100}%;background:${c}"></span>` : '').join('')}</div>
      <div class="legend"><span class="up">Купувати ${buy}</span><span>Тримати ${rc.hold}</span><span class="down">Продавати ${sell}</span></div>`;
    if (a.trend && a.trend.length > 1) {
      const prev = a.trend[a.trend.length - 1], pb = prev.strongBuy + prev.buy;
      const d = buy / T - pb / prev.total;
      if (Math.abs(d) >= 0.02) h += `<div class="small muted" style="margin-top:6px">Частка «купувати» ${d > 0 ? 'зросла' : 'впала'} з ${Math.round(pb / prev.total * 100)}% до ${Math.round(buy / T * 100)}% за ${a.trend.length - 1} міс.</div>`;
    }
  }
  const pt = a.priceTarget;
  if (pt && pt.low != null && pt.high != null) {
    const cur = research && research.price ? research.price.c : pt.current;
    const lo = Math.min(pt.low, cur || pt.low), hi = Math.max(pt.high, cur || pt.high), sp = hi - lo || 1;
    const pos = v => ((v - lo) / sp * 100).toFixed(1) + '%';
    // Keep labels inside the card: anchor left/right near the ends instead of centering.
    const lpos = v => { const q = (v - lo) / sp * 100; return `left:${q.toFixed(1)}%;transform:translateX(${q < 15 ? '0' : q > 85 ? '-100%' : '-50%'})`; };
    h += `<div class="target"><h2 style="margin:0">Цільова ціна на 12 міс.</h2>
      <div class="range"><div class="fill" style="left:${pos(pt.low)};right:${(100 - (pt.high - lo) / sp * 100).toFixed(1)}%"></div>
        ${cur ? `<div class="mk" style="left:${pos(cur)};background:var(--fg)"></div><div class="lb t" style="${lpos(cur)}">зараз ${smart(cur)}</div>` : ''}
        <div class="mk" style="left:${pos(pt.mean)};background:var(--acc)"></div><div class="lb b" style="${lpos(pt.mean)};color:var(--acc)">ціль ${smart(pt.mean)}</div>
      </div>
      <div class="kv"><span class="muted">Середня ціль</span><b>${money(pt.mean, pt.currency)}</b></div>
      <div class="kv"><span class="muted">Потенціал</span><b class="${cls(pt.upsidePct)}">${pt.upsidePct >= 0 ? '+' : ''}${fmt(pt.upsidePct, 1)}%</b></div>
      <div class="kv"><span class="muted">Мін / макс</span><b>${smart(pt.low)} / ${smart(pt.high)}</b></div></div>`;
  }
  if (a.actions && a.actions.length) {
    h += '<h2 style="margin:16px 0 0">Останні рішення банків</h2><ul class="acts">' + a.actions.slice(0, 6).map(x =>
      `<li><span class="d">${esc(x.date)}</span> · <b>${esc(x.firm)}</b> ${esc(ACT[x.action] || x.action)} ${esc(x.to)}${x.priceTarget ? `, ціль ${smart(x.priceTarget)}${x.priorPriceTarget ? ` <span class="muted">(було ${smart(x.priorPriceTarget)})</span>` : ''}` : ''}</li>`).join('') + '</ul>';
  }
  el.innerHTML = h;
}
function renderEvents(c) {
  if (!c || (!c.earningsDate && !c.exDividendDate)) { $('#ev-card').hidden = true; return; }
  const d = ts => new Date(ts * 1000).toLocaleDateString('uk-UA', { day: 'numeric', month: 'long', year: 'numeric' });
  const days = ts => Math.round((ts * 1000 - Date.now()) / 864e5);
  let h = '';
  if (c.earningsDate) { const n = days(c.earningsDate); h += `<div class="kv"><span class="muted">Звіт за квартал</span><b>${d(c.earningsDate)}</b></div>${n >= 0 ? `<div class="small muted">через ${n} дн.</div>` : ''}`; }
  if (c.exDividendDate) h += `<div class="kv"><span class="muted">Ex-dividend</span><b>${d(c.exDividendDate)}</b></div>`;
  if (c.dividendYield != null) h += `<div class="kv"><span class="muted">Дивідендна дохідність</span><b>${fmt(c.dividendYield * 100)}%</b></div>`;
  $('#ev-body').innerHTML = h; $('#ev-card').hidden = false;
}

// ── AI analysis (same /analyze the extension uses, cached 30 min per ticker) ─
let aiData = null;
const VCLS = { green: 'v-green', red: 'v-red', yellow: 'v-yellow', blue: 'v-blue' };
async function runAnalysis(t, seq) {
  aiData = null;
  try {
    const d = await api('/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticker: t, lang: 'ua' }) });
    if (seq !== loadSeq) return; aiData = d;
    if (research && !(research.price && research.price.name) && d._name) $('#q-name').textContent = d._name;
    const sec = (title, txt) => txt ? `<div class="ai-sec"><h3>${title}</h3><p>${esc(txt)}</p></div>` : '';
    $('#ai-body').innerHTML = `<span class="verdict ${VCLS[d.color] || 'v-blue'}">${esc(d.verdict || '—')}</span>
      <div class="tags">${d.sector ? `<span class="tag">${esc(d.sector)}</span>` : ''}${d.risk ? `<span class="tag">Ризик: ${esc(d.risk)}</span>` : ''}${d.trend ? `<span class="tag">Тренд: ${esc(d.trend)}</span>` : ''}${d.forWho ? `<span class="tag">Для кого: ${esc(d.forWho)}</span>` : ''}</div>
      ${sec('Що це за компанія', d.what)}${sec('Ризики', d.risks)}${sec('Прогноз', d.forecast)}${sec('Висновок', d.conclusion)}`;
    $('#ai-note').textContent = 'Groq AI · не фінансова порада';
  } catch (e) {
    if (seq !== loadSeq) return;
    $('#ai-body').innerHTML = `<span class="muted">${esc(e.message)}</span> <button class="pill" id="ai-retry">Спробувати ще</button>`;
    $('#ai-retry').onclick = () => { $('#ai-body').innerHTML = '<span class="muted">Готую AI-аналіз…</span>'; runAnalysis(t, seq); };
  }
}

// ── Watchlist follow ────────────────────────────────────────────────────────
function updateFollow() {
  const on = watch.includes(ticker); const b = $('#follow-btn');
  b.textContent = on ? '★ У списку' : '☆ Стежити'; b.classList.toggle('on', on);
}
$('#follow-btn').onclick = () => {
  watch = watch.includes(ticker) ? watch.filter(x => x !== ticker) : [ticker, ...watch];
  store.set('watch', watch); updateFollow(); renderStrip();
};

// ── Chat ────────────────────────────────────────────────────────────────────
$('#chat-fab').onclick = () => { $('#chat').hidden = false; $('#chat-fab').hidden = true; $('#chat-input').focus(); };
$('#chat-close').onclick = () => { $('#chat').hidden = true; $('#chat-fab').hidden = false; };
$('#chat-form').onsubmit = async e => {
  e.preventDefault();
  const q = $('#chat-input').value.trim(); if (!q) return;
  $('#chat-input').value = '';
  const log = $('#chat-log');
  log.insertAdjacentHTML('beforeend', `<div class="msg me">${esc(q)}</div><div class="msg ai muted" id="typing">Думаю…</div>`);
  log.scrollTop = log.scrollHeight;
  const ctx = ticker && chatHistory.length === 0 ? `(Я дивлюсь на ${ticker}.) ` : '';
  chatHistory.push({ role: 'user', content: ctx + q });
  try {
    const d = await api('/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: chatHistory.slice(-12), lang: 'ua', currency: 'USD', fxRate: 1 }) });
    chatHistory.push({ role: 'assistant', content: d.reply });
    $('#typing').outerHTML = `<div class="msg ai">${esc(d.reply)}</div>`;
  } catch (err) {
    chatHistory.pop();
    $('#typing').outerHTML = `<div class="msg ai">⚠ ${esc(err.message)}</div>`;
  }
  log.scrollTop = log.scrollHeight;
};


// ── History (recently viewed) ───────────────────────────────────────────────
function addHistory(t) {
  const h = store.get('hist', []).filter(x => x.t !== t);
  h.unshift({ t, at: Date.now() }); store.set('hist', h.slice(0, 40));
}
function showHistory() {
  document.title = 'Історія · Stock Analyzer'; showPage('history');
  const h = store.get('hist', []);
  const tb = $('#hist-table');
  if (!h.length) { tb.innerHTML = '<tr><td class="muted">Ти ще нічого не переглядав.</td></tr>'; return; }
  tb.innerHTML = '<tr><th>Тікер</th><th>Ціна</th><th>Сьогодні</th><th>Переглянуто</th></tr>' + h.map(x =>
    `<tr data-t="${esc(x.t)}"><td><b>${esc(x.t)}</b></td><td class="p">…</td><td class="c"></td><td class="muted">${new Date(x.at).toLocaleString('uk-UA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td></tr>`).join('');
  fillPrices(tb);
}
$('#hist-clear').onclick = () => { store.set('hist', []); showHistory(); };

// Fill .p (price) and .c (day %) cells of rows that carry data-t; click → stock page.
function fillPrices(root, after) {
  root.querySelectorAll('tr[data-t]').forEach(r => {
    r.querySelector('td b') && (r.querySelector('td b').onclick = () => go(r.dataset.t));
    stripItem(r.dataset.t).then(it => {
      const p = it.p || {}; const dp = p.dp != null ? p.dp : (p.pc ? (p.c - p.pc) / p.pc * 100 : null);
      const pe = r.querySelector('.p'); if (pe) pe.textContent = p.c ? money(p.c, p.cur) : '—';
      const c = r.querySelector('.c'); if (c) { c.className = 'c ' + cls(dp); c.textContent = dp == null ? '' : (dp >= 0 ? '+' : '') + fmt(dp) + '%'; }
      const sp = r.querySelector('.sp'); if (sp) sp.innerHTML = spark(it.closes, (dp || 0) >= 0);
      if (after) after(r, p);
    });
  });
}

// ── Watchlist page with price targets (alerts while the site is open) ───────
function showWatchlist() {
  document.title = 'Мій список · Stock Analyzer'; showPage('watchlist');
  const targets = store.get('targets', {});
  const tb = $('#wl-table');
  if (!watch.length) { tb.innerHTML = '<tr><td class="muted">Список порожній. Додай тікер вище.</td></tr>'; return; }
  tb.innerHTML = '<tr><th>Тікер</th><th>Ціна</th><th>Сьогодні</th><th>День</th><th>🎯 Ціль</th><th></th></tr>' + watch.map(t =>
    `<tr data-t="${esc(t)}"><td><b>${esc(t)}</b></td><td class="p">…</td><td class="c"></td><td class="sp" style="width:70px"></td>
      <td><input data-target="${esc(t)}" value="${targets[t] ? targets[t].price : ''}" placeholder="—" inputmode="decimal"></td>
      <td><button class="x" data-del="${esc(t)}" title="Прибрати">✕</button></td></tr>`).join('');
  fillPrices(tb, (r, p) => checkTarget(r.dataset.t, p.c, r));
  tb.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { watch = watch.filter(x => x !== b.dataset.del); store.set('watch', watch); showWatchlist(); renderStrip(); });
  tb.querySelectorAll('[data-target]').forEach(inp => inp.onchange = () => {
    const t = inp.dataset.target, v = parseFloat(inp.value.replace(',', '.')), tg = store.get('targets', {});
    const cur = stripCache[t] && stripCache[t].p ? stripCache[t].p.c : null;
    if (!v) delete tg[t]; else tg[t] = { price: v, dir: cur && v < cur ? 'down' : 'up', notified: false };
    store.set('targets', tg);
    if (v && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission();
    checkTarget(t, cur, inp.closest('tr'));
  });
}
function checkTarget(t, price, row) {
  const tg = store.get('targets', {}), x = tg[t];
  const hit = !!(x && price && (x.dir === 'up' ? price >= x.price : price <= x.price));
  if (row) row.classList.toggle('hit', hit);
  if (hit && !x.notified) {
    x.notified = true; store.set('targets', tg);
    try { if ('Notification' in window && Notification.permission === 'granted') new Notification('🎯 ' + t + ' досяг цілі', { body: 'Ціна ' + smart(price) + ', ціль ' + smart(x.price), icon: '/icon128.png' }); } catch { /* ignore */ }
  }
}
$('#wl-add').onsubmit = e => {
  e.preventDefault(); const t = $('#wl-t').value.trim().toUpperCase(); if (!t) return;
  if (!watch.includes(t)) { watch = [...watch, t]; store.set('watch', watch); }
  $('#wl-t').value = ''; showWatchlist(); renderStrip();
};
// Re-check targets every 2 minutes while any page is open.
setInterval(() => {
  const tg = store.get('targets', {});
  Object.keys(tg).forEach(t => { delete stripCache[t]; stripItem(t).then(it => it.p && checkTarget(t, it.p.c, !$('#watchlist').hidden ? document.querySelector(`#wl-table tr[data-t="${CSS.escape(t)}"]`) : null)); });
}, 120000);

// ── Portfolio ───────────────────────────────────────────────────────────────
// Lots: [{ t, n (shares), p (buy price, in the listing's currency), d (yyyy-mm-dd) }]
let fxCad = null;
async function fxRate() {
  if (fxCad) return fxCad;
  try { const r = await api('/fx?to=CAD'); fxCad = r.rate || 1.4; } catch { fxCad = 1.4; }
  return fxCad;
}
function showPortfolio() {
  document.title = 'Портфель · Stock Analyzer'; showPage('portfolio');
  renderPortfolio();
}
async function renderPortfolio() {
  const lots = store.get('pf', []);
  const tb = $('#pf-table');
  if (!lots.length) {
    tb.innerHTML = '<tr><td class="muted">Портфель порожній. Додай першу покупку у формі вище.</td></tr>';
    $('#pf-sum').innerHTML = ''; return;
  }
  const by = {};
  lots.forEach((l, i) => { (by[l.t] = by[l.t] || []).push({ ...l, i }); });
  const tickers = Object.keys(by);
  const [rate, items] = await Promise.all([fxRate(), Promise.all(tickers.map(t => stripItem(t)))]);
  const disp = store.get('pfCur', 'CAD');
  const toDisp = (v, cur) => { const usd = cur === 'CAD' ? v / rate : v; return disp === 'CAD' ? usd * rate : usd; };
  let totV = 0, totC = 0, totDay = 0;
  const rows = tickers.map((t, k) => {
    const p = (items[k] && items[k].p) || {}, cur = p.cur || 'USD';
    const n = by[t].reduce((s, l) => s + l.n, 0), cost = by[t].reduce((s, l) => s + l.n * l.p, 0);
    const avg = cost / n, val = p.c ? n * p.c : null, pl = val != null ? val - cost : null, plp = pl != null ? pl / cost * 100 : null;
    const day = p.c && p.pc ? n * (p.c - p.pc) : null;
    if (val != null) { totV += toDisp(val, cur); totC += toDisp(cost, cur); totDay += toDisp(day || 0, cur); }
    const sub = by[t].map(l => `<tr class="sub"><td>&nbsp;&nbsp;↳ ${esc(l.d || '')}</td><td>${fmt(l.n, l.n % 1 ? 4 : 0)} шт.</td><td>${smart(l.p)}</td><td></td><td></td><td></td><td><button class="x" data-lot="${l.i}" title="Видалити покупку">✕</button></td></tr>`).join('');
    return `<tr data-t="${esc(t)}"><td><b>${esc(t)}</b><span class="muted">${esc(cur)}</span></td><td>${fmt(n, n % 1 ? 4 : 0)}</td><td>${smart(avg)}</td><td>${p.c ? smart(p.c) : '—'}</td>
      <td>${val != null ? fmt(val) : '—'}</td><td class="${cls(pl)}">${pl != null ? sign(pl) + '<br><small>' + (plp >= 0 ? '+' : '') + fmt(plp) + '%</small>' : '—'}</td>
      <td class="${cls(day)}">${day != null ? sign(day) : '—'}</td></tr>` + sub;
  }).join('');
  tb.innerHTML = '<tr><th>Тікер</th><th>Кількість</th><th>Сер. ціна</th><th>Ціна</th><th>Вартість</th><th>Прибуток</th><th>За день</th></tr>' + rows;
  tb.querySelectorAll('tr[data-t] b').forEach(b => b.onclick = () => go(b.closest('tr').dataset.t));
  tb.querySelectorAll('[data-lot]').forEach(b => b.onclick = () => {
    const l = store.get('pf', []); l.splice(+b.dataset.lot, 1); store.set('pf', l); renderPortfolio();
  });
  const pl = totV - totC, plp = totC ? pl / totC * 100 : 0;
  $('#pf-sum').innerHTML = `
    <div><span>Вартість портфеля, <a href="#" id="pf-cur">${disp}</a></span><b>${fmt(totV)}</b></div>
    <div><span>Вкладено</span><b>${fmt(totC)}</b></div>
    <div><span>Прибуток / збиток</span><b class="${cls(pl)}">${sign(pl)} (${plp >= 0 ? '+' : ''}${fmt(plp)}%)</b></div>
    <div><span>Зміна за сьогодні</span><b class="${cls(totDay)}">${sign(totDay)}</b></div>`;
  $('#pf-cur').onclick = e => { e.preventDefault(); store.set('pfCur', disp === 'CAD' ? 'USD' : 'CAD'); renderPortfolio(); };
}
$('#pf-d').value = new Date().toISOString().slice(0, 10);
$('#pf-form').onsubmit = e => {
  e.preventDefault();
  const t = $('#pf-t').value.trim().toUpperCase(), n = parseFloat($('#pf-n').value.replace(',', '.')), p = parseFloat($('#pf-p').value.replace(',', '.'));
  if (!t || !(n > 0) || !(p > 0)) return;
  const l = store.get('pf', []); l.push({ t, n, p, d: $('#pf-d').value }); store.set('pf', l);
  $('#pf-t').value = ''; $('#pf-n').value = ''; $('#pf-p').value = ''; renderPortfolio();
};
$('#pf-export').onclick = () => {
  const blob = new Blob([JSON.stringify({ portfolio: store.get('pf', []), watchlist: watch, targets: store.get('targets', {}) }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'stock-analyzer-portfolio.json'; a.click();
};
$('#pf-import').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  const txt = await f.text(); let lots = [];
  try {
    if (/^\s*[{[]/.test(txt)) {
      const d = JSON.parse(txt);
      lots = (Array.isArray(d) ? d : d.portfolio || []).filter(x => x.t && x.n > 0 && x.p > 0);
      if (d.watchlist) { watch = [...new Set([...watch, ...d.watchlist])]; store.set('watch', watch); }
      if (d.targets) store.set('targets', { ...store.get('targets', {}), ...d.targets });
    } else {
      lots = txt.split(/\r?\n/).map(r => r.split(/[,;\t]/)).filter(c => c.length >= 3 && parseFloat(c[1]) > 0)
        .map(c => ({ t: c[0].trim().toUpperCase(), n: parseFloat(c[1]), p: parseFloat(c[2]), d: (c[3] || '').trim() }));
    }
  } catch { alert('Не вдалося прочитати файл'); return; }
  store.set('pf', store.get('pf', []).concat(lots)); e.target.value = ''; renderPortfolio(); renderStrip();
};

// ── Compare ─────────────────────────────────────────────────────────────────
function showCompare(arg) {
  document.title = 'Порівняти · Stock Analyzer'; showPage('compare');
  const [a, b] = (arg || '').toUpperCase().split(/\s*vs\s*|\//i).filter(Boolean);
  if (a) $('#cmp-a').value = a; if (b) $('#cmp-b').value = b;
  if (a && b) runCompare(a, b); else $('#cmp-out').innerHTML = '<p class="muted">Введи два тікери, наприклад GLW і APH.</p>';
}
$('#cmp-form').onsubmit = e => {
  e.preventDefault(); const a = $('#cmp-a').value.trim().toUpperCase(), b = $('#cmp-b').value.trim().toUpperCase();
  if (a && b) location.hash = '#/compare/' + encodeURIComponent(a) + '/' + encodeURIComponent(b);
};
async function runCompare(a, b) {
  const out = $('#cmp-out'); out.innerHTML = '<p class="muted">Завантаження…</p>';
  const get = t => Promise.all([api('/research?ticker=' + encodeURIComponent(t)).catch(() => null), api('/history?ticker=' + encodeURIComponent(t) + '&range=1y&interval=1d').catch(() => null)]);
  const [[ra, ha], [rb, hb]] = await Promise.all([get(a), get(b)]);
  const COL = ['var(--acc)', '#f59e0b'];
  const ret = (h, days) => { const c = h ? h.bars.map(x => x.c).filter(v => v != null) : []; return c.length > days ? (c[c.length - 1] / c[c.length - 1 - days] - 1) * 100 : null; };
  const card = (t, r, h, i) => {
    if (!r) return `<div class="card"><h3>${esc(t)}</h3><p class="muted">Не знайдено.</p></div>`;
    const p = r.price || {}, an = r.analysts || {}, rc = an.recommendation, pt = an.priceTarget;
    const pct = v => v == null ? '—' : `<span class="${cls(v)}">${v >= 0 ? '+' : ''}${fmt(v)}%</span>`;
    return `<div class="card"><h3><span class="legend-dot" style="background:${COL[i]}"></span><a href="#/${encodeURIComponent(t)}">${esc(p.sym || t)}</a></h3>
      <div class="muted small">${esc(p.name || '')}</div>
      <div class="q-price" style="font-size:30px;margin:6px 0">${p.c ? money(p.c, p.cur) : '—'}</div>
      <div class="kv"><span class="muted">Сьогодні</span><b>${pct(p.dp)}</b></div>
      <div class="kv"><span class="muted">Місяць</span><b>${pct(ret(h, 21))}</b></div>
      <div class="kv"><span class="muted">Рік</span><b>${pct(ret(h, 250))}</b></div>
      <div class="kv"><span class="muted">Аналітики «купувати»</span><b>${rc ? Math.round((rc.strongBuy + rc.buy) / rc.total * 100) + '% з ' + rc.total : '—'}</b></div>
      <div class="kv"><span class="muted">Консенсус</span><b>${an.consensus && an.consensus.key ? esc(REC[an.consensus.key] || an.consensus.key) : '—'}</b></div>
      <div class="kv"><span class="muted">Ціль 12 міс. / потенціал</span><b>${pt ? smart(pt.mean) + ' / ' + pct(pt.upsidePct) : '—'}</b></div>
      <div class="kv"><span class="muted">Наступний звіт</span><b>${r.calendar && r.calendar.earningsDate ? new Date(r.calendar.earningsDate * 1000).toLocaleDateString('uk-UA') : '—'}</b></div>
      <div class="kv"><span class="muted">Дивіденди</span><b>${r.calendar && r.calendar.dividendYield != null ? fmt(r.calendar.dividendYield * 100) + '%' : '—'}</b></div></div>`;
  };
  out.innerHTML = `<div class="card"><h2>Зміна за рік, %</h2><div class="chart" id="cmp-chart" style="height:260px"></div></div><div class="cmp">${card(a, ra, ha, 0)}${card(b, rb, hb, 1)}</div>`;
  // Overlay: both normalized to % change since the start of the window.
  const el = $('#cmp-chart'), W = el.clientWidth || 800, H = 260, L = 8, R = 56, T = 10, B = 24;
  const series = [ha, hb].map(h => h ? h.bars.filter(x => x.c != null) : []);
  const norm = series.map(s => s.length ? s.map(x => (x.c / s[0].c - 1) * 100) : []);
  const all = norm.flat(); if (!all.length) { el.innerHTML = '<div class="chart-msg muted">Немає даних.</div>'; return; }
  let mn = Math.min(0, ...all), mx = Math.max(0, ...all); const pad = (mx - mn) * 0.08 || 1; mn -= pad; mx += pad;
  const y = v => T + (1 - (v - mn) / (mx - mn)) * (H - T - B);
  const paths = norm.map((s, i) => s.length < 2 ? '' : `<path d="${s.map((v, k) => (k ? 'L' : 'M') + (L + k / (s.length - 1) * (W - L - R)).toFixed(1) + ' ' + y(v).toFixed(1)).join('')}" fill="none" stroke="${COL[i]}" stroke-width="2"/>`).join('');
  const grid = [0, 1, 2, 3, 4].map(k => { const v = mn + (mx - mn) * k / 4; return `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${W - R + 8}" y="${y(v) + 4}" style="fill:var(--muted);font:12px var(--mono)">${v >= 0 ? '+' : ''}${fmt(v, 0)}%</text>`; }).join('');
  const s0 = series.find(s => s.length) || [];
  const xl = s0.length ? [0, Math.floor(s0.length / 2), s0.length - 1].map((k, j) => `<text x="${L + k / (s0.length - 1) * (W - L - R)}" y="${H - 6}" text-anchor="${['start', 'middle', 'end'][j]}" style="fill:var(--muted);font:12px var(--mono)">${new Date(s0[k].t).toLocaleDateString('uk-UA', { month: 'short', year: 'numeric' })}</text>`).join('') : '';
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid}<line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="var(--muted)" stroke-dasharray="3 4"/>${paths}${xl}</svg>`;
}

$('#to-pf').onclick = () => { location.hash = '#/portfolio'; setTimeout(() => { $('#pf-t').value = lastTicker; $('#pf-n').focus(); }, 0); };
$('#to-cmp').onclick = () => { location.hash = '#/compare'; setTimeout(() => { $('#cmp-a').value = lastTicker; $('#cmp-b').focus(); }, 0); };

route();

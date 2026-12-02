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

const DEFAULT_WATCH = ['SNDK', 'GLW', 'ENB.TO', 'MSFT', 'NVDA', 'QQQ', 'TD.TO', 'BTC'];
let watch = store.get('watch', DEFAULT_WATCH);
let ticker = '', period = '1d', loadSeq = 0;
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
function route() {
  const t = decodeURIComponent((location.hash.match(/^#\/(.+)/) || [])[1] || '').toUpperCase();
  if (t) showStock(t); else showHome();
}
window.addEventListener('hashchange', route);
$('#logo').onclick = e => { e.preventDefault(); go(''); };
$('#nav-markets').onclick = e => { e.preventDefault(); go(''); };
$('#search-form').onsubmit = e => { e.preventDefault(); const v = $('#search').value.trim(); if (v) { go(v); $('#search').blur(); } };

// ── Home: market overview ────────────────────────────────────────────────────
async function showHome() {
  ticker = ''; document.title = 'Stock Analyzer'; renderStrip();
  $('#stock').hidden = true; $('#home').hidden = false;
  $('#market-grid').innerHTML = '<div class="mcard skel" style="height:86px"></div>'.repeat(4);
  api('/market').then(m => {
    const map = { SP500: 'SPY', NASDAQ: 'QQQ', BTC: 'BTC', GOLD: 'GLD' };
    $('#market-grid').innerHTML = Object.entries(m).map(([k, v]) =>
      `<button class="mcard" data-t="${map[k] || k}"><div class="n">${esc(v.label)}</div><div class="v">${smart(v.c)}</div><div class="${cls(v.pct)}">${v.pct >= 0 ? '▲' : '▼'} ${fmt(Math.abs(v.pct))}%</div></button>`).join('');
    $('#market-grid').querySelectorAll('.mcard').forEach(b => b.onclick = () => go(b.dataset.t));
  }).catch(() => { $('#market-grid').innerHTML = '<p class="muted">Не вдалося завантажити ринок.</p>'; });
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
  const seq = ++loadSeq; ticker = t; period = '1d'; research = null; yearBars = null; dayBars = null;
  document.title = t + ' · Stock Analyzer';
  $('#home').hidden = true; $('#stock').hidden = false; renderStrip(); updateFollow();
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

route();

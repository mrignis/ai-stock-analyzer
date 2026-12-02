'use strict';

// ── Analysis & Render ──────────────────────────────────────────────────────────
// Extracted from popup.js (multi-script split). Shares the global scope; loaded
// before popup.js. Deps (runtime): WORKER_URL, lang, currentTicker, currentData,
// fxRate, watchlist (popup.js); cacheGet/cacheSet, fmtMoney, formatPrice,
// formatChange, pillClass, loadLivePrice (core.js); renderChart (popup-charts.js);
// addToHistory (popup.js). Callers are runtime.

// ── Analysis ──────────────────────────────────────────────────────────────────
var currentAbort = null;

function stopAnalysis() {
  if (currentAbort) { currentAbort.abort(); currentAbort = null; }
  currentTicker = ''; currentData = null;
  document.getElementById('loading-state').style.display = 'none';
  document.getElementById('empty-state').style.display = 'block';
  document.getElementById('price-box').style.display = 'none';
  document.getElementById('result').style.display = 'none';
  document.getElementById('stop-btn').style.display = 'none';
  document.getElementById('analyze-btn').style.display = 'block';
}

function runAnalysis() {
  var raw = document.getElementById('ticker-input').value.trim().toUpperCase();
  if (!raw) return;
  if (currentAbort) { currentAbort.abort(); }
  currentAbort = new AbortController();
  currentTicker = raw; currentData = null;

  document.getElementById('empty-state').style.display = 'none';
  document.getElementById('result').style.display = 'none';
  document.getElementById('price-box').style.display = 'none';
  document.getElementById('analyze-btn').style.display = 'none';
  document.getElementById('stop-btn').style.display = 'block';

  // Cache key includes lang — UA and EN results cached separately
  var cacheKey = 'analyze_' + raw + '_' + lang;

  // Check cache first — show result instantly if available (SWR: also revalidate
  // in the background when the cached verdict is stale, so the user sees fresh data
  // without an empty screen, plus a freshness stamp).
  cacheGetFull(cacheKey, CACHE_ANALYZE_TTL, function(entry) {
    if (currentTicker !== raw) return; // a newer analysis started — drop stale callback
    var cached = entry && entry.d;
    // A cached analysis without a live price is a broken artifact (e.g. the
    // pre-registry fabrications) — ignore it and fetch fresh instead
    if (cached && (!cached._quote || !cached._quote.c)) { cached = null; entry = null; }
    if (cached) {
      document.getElementById('loading-state').style.display = 'none';
      // Show cached price immediately (instant UX — stale-while-revalidate)
      if (cached._quote && cached._quote.c > 0) renderPrice(cached._quote);
      // Also fetch fresh price in background — updates price box silently when ready
      fetchFreshPrice(raw, cached);
      finish(raw, normalizeAI(cached), entry.t);
      // SWR: cached verdict older than 5 min → silently refresh it in the background
      if (Date.now() - entry.t > SWR_ANALYZE_STALE) {
        renderFreshness(entry.t, true);
        analyzeFetch(raw, cacheKey, true);
      }
      return;
    }

    // No cache — show loading skeleton and fetch
    document.getElementById('loading-state').style.display = 'block';
    document.getElementById('loading-msg').textContent = L('Аналізую ', 'Analyzing ', 'Analyse de ') + raw + '...';

    // Price arrives in ~0.3s — show it immediately while the AI (3-5s)
    // is still thinking, so the screen is never "all skeleton"
    fetchFreshPrice(raw, null);
    analyzeFetch(raw, cacheKey, false);
  });
}

// Runs the /analyze network call. silent=true is the SWR background refresh: no
// loading skeleton, no 65s auto-abort, and failures are swallowed so the stale
// cached result stays on screen. silent=false is the foreground path.
function analyzeFetch(raw, cacheKey, silent) {
  var signal = null, timeoutId = null;
  if (!silent) {
    // Guard: the analysis may have been stopped/superseded during the async cache
    // lookup, which nulls currentAbort — bail instead of crashing on `.signal`.
    if (!currentAbort) return;
    var thisAbort = currentAbort;
    signal = thisAbort.signal;
    // Auto-abort after 65s (Groq can queue under load) — only nulls its OWN
    // controller, so a stale timeout never kills a newer analysis.
    timeoutId = setTimeout(function() {
      if (currentAbort === thisAbort) { currentAbort.abort(); currentAbort = null; }
    }, 65000);
    setTimeout(function() {
      var msgEl = document.getElementById('loading-msg');
      if (msgEl && document.getElementById('loading-state').style.display !== 'none') {
        msgEl.textContent = L('AI перевантажений, ще секунд 20-30...', 'AI is busy, ~20-30 more seconds...', "L'IA est occupée, encore ~20-30 secondes...");
      }
    }, 15000);
  }
  fetch(WORKER_URL + '/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticker: raw, lang: lang }),
    signal: signal,
  })
    .then(function(r) { return r.text(); })
    .then(function(txt) {
      // Cloudflare returns an HTML error page when the worker crashes or
      // times out — show a human message instead of a JSON parse error
      try { return JSON.parse(txt); }
      catch (_) {
        throw new Error(L('Сервер тимчасово недоступний. Спробуй ще раз за хвилину.', 'Server temporarily unavailable. Try again in a minute.', 'Serveur temporairement indisponible. Réessayez dans une minute.'));
      }
    })
    .then(function(data) {
      if (timeoutId) clearTimeout(timeoutId);
      if (currentTicker !== raw) return; // stale response — user already analyzes another ticker
      if (data.error) { if (silent) return; throw new Error('Worker: ' + data.error + (data.raw ? ' | ' + data.raw.slice(0, 100) : '')); }
      cacheSet(cacheKey, data); // Save to cache (includes lang)
      // The server may resolve a typed NAME to a real symbol (SIXT -> TSLX):
      // use the resolved ticker for the price and the header, or the price
      // lookup misses and the box stays empty
      var realT = data._ticker || raw;
      currentTicker = realT;
      // Always refetch a live /price here. The /analyze blob may be served from
      // the worker's 30-min edge cache, so its _quote can be up to 30 min stale —
      // seeding the price cache from it would show a stale price. _quote still
      // rides along as fetchFreshPrice's fallback if the live /price call fails.
      fetchFreshPrice(realT, data);
      finish(realT, normalizeAI(data), Date.now());
    })
    .catch(function(e) {
      if (timeoutId) clearTimeout(timeoutId);
      if (silent) return; // background refresh failed — keep the stale result silently
      if (e.name === 'AbortError') {
        showError(L('Час очікування вийшов. Спробуй ще раз.', 'Request timed out. Please try again.', 'Délai dépassé. Veuillez réessayer.'));
        return;
      }
      var msg = e.message || '';
      var retryMatch = msg.match(/retry in ([\d.]+)s/i);
      if (msg.toLowerCase().includes('quota') || msg.toLowerCase().includes('exhausted') || msg.toLowerCase().includes('rate')) {
        var sec = retryMatch ? Math.ceil(parseFloat(retryMatch[1])) : 60;
        msg = L('⏳ Перевищено ліміт. Спробуй через ' + sec + ' сек.', '⏳ Rate limit. Try again in ' + sec + ' sec.', '⏳ Limite atteinte. Réessayez dans ' + sec + ' s.');
      }
      showError(msg || L('Помилка з\'єднання', 'Connection error', 'Erreur de connexion'));
    });
}

function fetchFreshPrice(raw, fallbackData) {
  loadLivePrice(raw, function(d) {
    if (currentTicker !== raw) return; // late callback after Stop or a newer analysis
    if (d && d.c && d.c > 0) {
      renderPrice(d);
    } else if (fallbackData && fallbackData._quote && fallbackData._quote.c) {
      renderPrice(fallbackData._quote);
    }
  });
}


function renderPrice(q) {
  if (!q || !q.c) return;
  // Percent is currency-free; compute it from the raw (native) quote. The price/
  // change amounts must be converted native→USD (a .TO quote is CAD, .L is GBP)
  // before fxRate scales them into the display currency — else fmtMoney/formatPrice
  // would mislabel a foreign price as USD or double-convert it.
  var pct = q.pc > 0 ? ((q.c - q.pc) / q.pc) * 100 : 0;
  priceToUSD(q, function(u) {
    var change = u.pc > 0 ? u.c - u.pc : 0;
    showPrice({
      price: formatPrice(u.c * fxRate),
      change: (change >= 0 ? '+' : '') + formatChange(change * fxRate),
      pct: (pct >= 0 ? '+' : '') + pct.toFixed(2),
      currency: currency,
    });
  });
}

function showPrice(info) {
  var el = document.getElementById('price-box');
  if (!info) { el.style.display = 'none'; return; }
  var up = parseFloat(info.change) >= 0;
  var c = up ? 'var(--green)' : 'var(--red)';
  var a = up ? '▲' : '▼';
  el.style.display = 'flex';
  el.innerHTML =
    '<span style="font-size:20px;font-weight:600;font-family:var(--mono);color:var(--text)">' + info.currency + ' ' + info.price + '</span>' +
    '<span style="font-size:12px;font-family:var(--mono);color:' + c + ';margin-left:10px">' + a + ' ' + info.change + ' (' + info.pct + '%)</span>' +
    '<span style="font-size:9px;color:var(--dim);font-family:var(--mono);margin-left:auto">Finnhub</span>';
}


function normalizeAI(j) {
  return {
    sector: j.sector || '',
    risk: j.risk || '',
    trend: j.trend || '',
    forWho: j.forWho || '',
    what: j.what || '',
    risks: j.risks || '',
    forecast: j.forecast || '',
    conclusion: j.conclusion || '',
    verdict: normalizeVerdict(j.verdict || '', lang),
    color: j.color || 'blue',
    dir: j.dir || j.trend_dir || 'flat',
    analysts: j._analysts || j.analysts || null, // Wall-Street consensus (null for crypto/foreign)
  };
}

// French layer keyed by the normalized ENGLISH result — avoids adding `fr` to
// every map entry. AI already answers in French in FR mode; this fixes the
// watchlist/home pills that are stored/normalized as English (Pylyp's screenshot).
var VERDICT_FR = {
  'Buy': 'Acheter', 'Sell': 'Vendre', 'Hold': 'Conserver', 'Stable': 'Stable',
  'Risky': 'Risqué', 'Promising': 'Prometteur', 'Caution': 'Prudence',
  'Situational': 'Situationnel', 'Avoid': 'À éviter', 'Strong Buy': 'Achat fort',
  'Neutral': 'Neutre', 'Negative': 'Négatif', 'Positive': 'Positif',
  'Growth': 'Croissance', 'Decline': 'Déclin'
};
var SECTOR_FR = {
  'Technology': 'Technologie', 'Semiconductors': 'Semi-conducteurs',
  'Automotive': 'Automobile', 'Auto / Energy': 'Auto / Énergie',
  'Social Media / AI': 'Réseaux sociaux / IA', 'E-commerce / Cloud': 'E-commerce / Cloud',
  'Consumer Goods': 'Biens de consommation', 'Consumer Discretionary': 'Consommation discrétionnaire',
  'Healthcare': 'Santé', 'Financials': 'Finance', 'Finance': 'Finance',
  'Financial Services': 'Services financiers', 'Mining': 'Exploitation minière',
  'Index Fund': 'Fonds indiciel', 'Commodity Fund': 'Fonds de matières premières',
  'Information Technology': "Technologies de l'information", 'Communication Services': 'Services de communication',
  'Energy': 'Énergie', 'Utilities': 'Services publics', 'Real Estate': 'Immobilier',
  'Materials': 'Matériaux', 'Industrials': 'Industrie', 'Defense': 'Défense',
  'Biotech': 'Biotech', 'Biotechnology': 'Biotechnologie', 'Pharmaceuticals': 'Pharmaceutique',
  'Cloud Computing': 'Cloud', 'Artificial Intelligence': 'Intelligence artificielle',
  'Quantum Computing': 'Informatique quantique', 'Food & Beverage': 'Alimentation & boissons',
  'Retail': 'Commerce de détail', 'Media': 'Médias', 'Streaming': 'Streaming',
  'Financial': 'Financier', 'Cryptocurrency': 'Cryptomonnaie', 'Digital Assets': 'Actifs numériques',
  'Gold': 'Or', 'Silver': 'Argent', 'Oil': 'Pétrole', 'Natural Gas': 'Gaz naturel',
  'Commodities': 'Matières premières', 'Commodity': 'Matières premières',
  'Broad Market': 'Marché large', 'Total Market': 'Marché total', 'Emerging Markets': 'Marchés émergents',
  'Bonds': 'Obligations', 'Treasury': 'Bons du Trésor', 'Dividend': 'Dividende', 'ETF': 'FNB',
  'Software': 'Logiciels', 'Cybersecurity': 'Cybersécurité', 'Telecom': 'Télécoms',
  'Banking': 'Banques', 'Insurance': 'Assurance', 'Oil & Gas': 'Pétrole et gaz',
  'Aerospace & Defense': 'Aérospatiale et défense', 'Transportation': 'Transport',
  'International': 'International', 'Consumer Staples': 'Biens de consommation de base',
  'Index Fund': 'Fonds indiciel'
};

function normalizeVerdict(verdict, lang) {
  if (!verdict) return verdict;
  var v = verdict.toLowerCase().trim();
  var map = {
    'buy': { ua: 'Купувати', en: 'Buy' },
    'sell': { ua: 'Продавати', en: 'Sell' },
    'hold': { ua: 'Тримати', en: 'Hold' },
    'stable': { ua: 'Стабільно', en: 'Stable' },
    'risky': { ua: 'Ризиковано', en: 'Risky' },
    'promising': { ua: 'Перспективно', en: 'Promising' },
    'caution': { ua: 'Обережно', en: 'Caution' },
    'cautious': { ua: 'Обережно', en: 'Caution' },
    'situational': { ua: 'Ситуаційно', en: 'Situational' },
    'avoid': { ua: 'Уникати', en: 'Avoid' },
    'strong buy': { ua: 'Активно купувати', en: 'Strong Buy' },
    'bullish': { ua: 'Перспективно', en: 'Promising' },
    'bearish': { ua: 'Ризиковано', en: 'Risky' },
    'neutral': { ua: 'Нейтрально', en: 'Neutral' },
    'купувати': { ua: 'Купувати', en: 'Buy' },
    'купити': { ua: 'Купувати', en: 'Buy' },
    'продавати': { ua: 'Продавати', en: 'Sell' },
    'тримати': { ua: 'Тримати', en: 'Hold' },
    'стабільно': { ua: 'Стабільно', en: 'Stable' },
    'ризиковано': { ua: 'Ризиковано', en: 'Risky' },
    'перспективно': { ua: 'Перспективно', en: 'Promising' },
    'обережно': { ua: 'Обережно', en: 'Caution' },
    'ситуаційно': { ua: 'Ситуаційно', en: 'Situational' },
    'уникати': { ua: 'Уникати', en: 'Avoid' },
    'нейтрально': { ua: 'Нейтрально', en: 'Neutral' },
    'negative': { ua: 'Негативний', en: 'Negative' },
    'негативний': { ua: 'Негативний', en: 'Negative' },
    'positive': { ua: 'Позитивний', en: 'Positive' },
    'позитивний': { ua: 'Позитивний', en: 'Positive' },
    'growth': { ua: 'Зростання', en: 'Growth' },
    'зростання': { ua: 'Зростання', en: 'Growth' },
    'decline': { ua: 'Спад', en: 'Decline' },
    'спад': { ua: 'Спад', en: 'Decline' },
  };
  var found = map[v];
  // Fully bidirectional: a verdict stored in ANY language (English canonical, or a
  // UA/FR value that isn't itself a key) still re-localizes on a language switch.
  if (!found) { for (var mk in map) { if (map[mk].en.toLowerCase() === v || map[mk].ua.toLowerCase() === v) { found = map[mk]; break; } } }
  // A verdict may have been STORED in French (watchlist saved during FR analysis) —
  // reverse-map the French word back to canonical English so it re-localizes.
  if (!found) { for (var k in VERDICT_FR) { if (VERDICT_FR[k].toLowerCase() === v) { found = map[k.toLowerCase()]; break; } } }
  var en = found ? found.en : (verdict.charAt(0).toUpperCase() + verdict.slice(1));
  if (lang === 'fr') return VERDICT_FR[en] || en; // AI's own FR word passes through
  return found ? (found[lang] || found.en) : en;
}

// Client mirror of the worker's ETF_THEME — a safety net so a known ETF shows its
// correct theme INSTANTLY, even if a stale edge-cache or an old stored analysis
// said otherwise (GLD "Index Fund"/"Financial Services"). Keep in sync w/ worker.js.
var ETF_THEME = {
  SPY:'S&P 500', SPX:'S&P 500', VOO:'S&P 500', IVV:'S&P 500', SPLG:'S&P 500',
  QQQ:'Nasdaq 100', QQQM:'Nasdaq 100', DIA:'Dow Jones',
  VTI:'Broad Market', ITOT:'Broad Market', SCHB:'Broad Market', IWM:'Broad Market', VUG:'Broad Market', VTV:'Broad Market',
  GLD:'Gold', IAU:'Gold', SGOL:'Gold', GLDM:'Gold', SLV:'Silver', SIVR:'Silver',
  USO:'Oil', BNO:'Oil', UNG:'Commodities',
  TLT:'Bonds', IEF:'Bonds', SHY:'Bonds', BND:'Bonds', AGG:'Bonds', LQD:'Bonds', HYG:'Bonds',
  VEA:'International', VXUS:'International', EFA:'International', VWO:'Emerging Markets', EEM:'Emerging Markets',
  VYM:'Dividend', VIG:'Dividend', SCHD:'Dividend',
  VGT:'Technology', XLK:'Technology', SMH:'Semiconductors', SOXX:'Semiconductors',
  ARKK:'Technology', ARKG:'Biotechnology', XBI:'Biotechnology',
  XLB:'Materials', XLC:'Communication Services', XLE:'Energy', XLF:'Financial Services',
  XLI:'Industrials', XLP:'Consumer Staples', XLU:'Utilities', XLV:'Healthcare', XLRE:'Real Estate', XLY:'Consumer Discretionary',
};
// The theme for a known ETF ticker, else the given (AI) sector. Strips any exchange
// suffix so GLD.TO etc. still match.
function etfSector(ticker, stored) {
  var t = String(ticker || '').toUpperCase().replace(/\.[A-Z]{1,3}$/, '');
  return ETF_THEME[t] || stored;
}

function normalizeSector(sector, lang) {
  if (!sector) return sector;
  var map = {
    // English keys
    'technology': { ua: 'Технології', en: 'Technology' },
    'semiconductors': { ua: 'Напівпровідники', en: 'Semiconductors' },
    'automotive': { ua: 'Автомобілі', en: 'Automotive' },
    'automobiles': { ua: 'Автомобілі', en: 'Automotive' },
    'auto / energy': { ua: 'Авто / Енергетика', en: 'Auto / Energy' },
    'social media / ai': { ua: 'Соц. мережі / AI', en: 'Social Media / AI' },
    'e-commerce / cloud': { ua: 'E-commerce / Cloud', en: 'E-commerce / Cloud' },
    'consumer goods': { ua: 'Споживчі товари', en: 'Consumer Goods' },
    'consumer discretionary': { ua: 'Споживчі товари', en: 'Consumer Discretionary' },
    'healthcare': { ua: 'Охорона здоровя', en: 'Healthcare' },
    'financials': { ua: 'Фінанси', en: 'Financials' },
    'finance': { ua: 'Фінанси', en: 'Finance' },
    'information technology': { ua: 'Інф. технології', en: 'Information Technology' },
    'communication services': { ua: 'Комунікації', en: 'Communication Services' },
    'energy': { ua: 'Енергетика', en: 'Energy' },
    'utilities': { ua: 'Комунальні', en: 'Utilities' },
    'real estate': { ua: 'Нерухомість', en: 'Real Estate' },
    'materials': { ua: 'Матеріали', en: 'Materials' },
    'industrials': { ua: 'Промисловість', en: 'Industrials' },
    'defense': { ua: 'Оборонна пром.', en: 'Defense' },
    'biotech': { ua: 'Біотехнології', en: 'Biotech' },
    'biotechnology': { ua: 'Біотехнології', en: 'Biotechnology' },
    'pharmaceuticals': { ua: 'Фармацевтика', en: 'Pharmaceuticals' },
    'cloud computing': { ua: 'Хмарні обч.', en: 'Cloud Computing' },
    'artificial intelligence': { ua: 'Штучний інтелект', en: 'Artificial Intelligence' },
    'quantum computing': { ua: 'Квантові обч.', en: 'Quantum Computing' },
    'food & beverage': { ua: 'Їжа і напої', en: 'Food & Beverage' },
    'retail': { ua: 'Роздрібна торг.', en: 'Retail' },
    'media': { ua: 'Медіа', en: 'Media' },
    'streaming': { ua: 'Стрімінг', en: 'Streaming' },
    // Ukrainian keys
    'технології': { ua: 'Технології', en: 'Technology' },
    'напівпровідники': { ua: 'Напівпровідники', en: 'Semiconductors' },
    'автомобілі': { ua: 'Автомобілі', en: 'Automotive' },
    'автомобільна промисловість': { ua: 'Автомобілі', en: 'Automotive' },
    'авто / енергетика': { ua: 'Авто / Енергетика', en: 'Auto / Energy' },
    'соц. мережі / ai': { ua: 'Соц. мережі / AI', en: 'Social Media / AI' },
    'споживчі товари': { ua: 'Споживчі товари', en: 'Consumer Goods' },
    'охорона здоровя': { ua: 'Охорона здоровя', en: 'Healthcare' },
    'фінанси': { ua: 'Фінанси', en: 'Finance' },
    'фінансові послуги': { ua: 'Фінансові послуги', en: 'Financial Services' },
    'фінансовий сектор': { ua: 'Фінанси', en: 'Finance' },
    'фінансовий': { ua: 'Фінансовий', en: 'Financial' },
    'financial': { ua: 'Фінансовий', en: 'Financial' },
    'finance': { ua: 'Фінанси', en: 'Finance' },
    // Crypto — the AI otherwise labels BTC/ETH "Фінансовий"/"Financial" in the
    // analysis language, which then never re-localized on a language switch.
    'cryptocurrency': { ua: 'Криптовалюта', en: 'Cryptocurrency' },
    'crypto': { ua: 'Криптовалюта', en: 'Cryptocurrency' },
    'криптовалюта': { ua: 'Криптовалюта', en: 'Cryptocurrency' },
    'крипта': { ua: 'Криптовалюта', en: 'Cryptocurrency' },
    'digital assets': { ua: 'Цифрові активи', en: 'Digital Assets' },
    // Full canonical enum — the worker constrains the AI to THIS set, so every
    // sector is known and translatable (no free-text that shows untranslated).
    'software': { ua: 'Програмне забезпечення', en: 'Software' },
    'cybersecurity': { ua: 'Кібербезпека', en: 'Cybersecurity' },
    'telecom': { ua: 'Телекомунікації', en: 'Telecom' },
    'telecommunications': { ua: 'Телекомунікації', en: 'Telecom' },
    'banking': { ua: 'Банківська справа', en: 'Banking' },
    'banks': { ua: 'Банківська справа', en: 'Banking' },
    'insurance': { ua: 'Страхування', en: 'Insurance' },
    'oil & gas': { ua: 'Нафта і газ', en: 'Oil & Gas' },
    'oil and gas': { ua: 'Нафта і газ', en: 'Oil & Gas' },
    'aerospace & defense': { ua: 'Аерокосмос і оборона', en: 'Aerospace & Defense' },
    'aerospace and defense': { ua: 'Аерокосмос і оборона', en: 'Aerospace & Defense' },
    'transportation': { ua: 'Транспорт', en: 'Transportation' },
    'international': { ua: 'Міжнародні', en: 'International' },
    'consumer staples': { ua: 'Товари першої потреби', en: 'Consumer Staples' },
    'index fund': { ua: 'Індексний фонд', en: 'Index Fund' },
    // ETF / index / commodity fund THEMES — the worker tells the AI to label funds
    // by their theme (Gold, Broad Market…) instead of a company sector. These must
    // translate too (Pylyp: GLD showed "Gold"/"Financial Services", untranslated).
    // Proper index names (S&P 500, Nasdaq 100, Dow Jones) intentionally pass through.
    'gold': { ua: 'Золото', en: 'Gold' },
    'silver': { ua: 'Срібло', en: 'Silver' },
    'oil': { ua: 'Нафта', en: 'Oil' },
    'crude oil': { ua: 'Нафта', en: 'Oil' },
    'natural gas': { ua: 'Природний газ', en: 'Natural Gas' },
    'commodities': { ua: 'Сировина', en: 'Commodities' },
    'commodity': { ua: 'Сировина', en: 'Commodity' },
    'broad market': { ua: 'Широкий ринок', en: 'Broad Market' },
    'total market': { ua: 'Весь ринок', en: 'Total Market' },
    'emerging markets': { ua: 'Ринки, що розвиваються', en: 'Emerging Markets' },
    'bonds': { ua: 'Облігації', en: 'Bonds' },
    'treasury': { ua: 'Казначейські облігації', en: 'Treasury' },
    'treasuries': { ua: 'Казначейські облігації', en: 'Treasury' },
    'dividend': { ua: 'Дивідендні', en: 'Dividend' },
    'etf': { ua: 'Біржовий фонд', en: 'ETF' },
    'гірничодобувна промисловість': { ua: 'Гірничодобувна', en: 'Mining' },
    'гірничодобувна': { ua: 'Гірничодобувна', en: 'Mining' },
    'видобуток': { ua: 'Видобуток', en: 'Mining' },
    'mining': { ua: 'Гірничодобувна', en: 'Mining' },
    'нерухомість': { ua: 'Нерухомість', en: 'Real Estate' },
    'промисловість': { ua: 'Промисловість', en: 'Industrials' },
    'індексний фонд': { ua: 'Індексний фонд', en: 'Index Fund' },
    'товарний фонд': { ua: 'Товарний фонд', en: 'Commodity Fund' },
    'інф. технології': { ua: 'Інф. технології', en: 'Information Technology' },
    'комунікації': { ua: 'Комунікації', en: 'Communication Services' },
    'енергетика': { ua: 'Енергетика', en: 'Energy' },
    'комунальні': { ua: 'Комунальні', en: 'Utilities' },
    'нерухомість': { ua: 'Нерухомість', en: 'Real Estate' },
    'матеріали': { ua: 'Матеріали', en: 'Materials' },
    'промисловість': { ua: 'Промисловість', en: 'Industrials' },
    'оборонна пром.': { ua: 'Оборонна пром.', en: 'Defense' },
    'біотехнології': { ua: 'Біотехнології', en: 'Biotechnology' },
    'фармацевтика': { ua: 'Фармацевтика', en: 'Pharmaceuticals' },
    'хмарні обч.': { ua: 'Хмарні обч.', en: 'Cloud Computing' },
    'штучний інтелект': { ua: 'Штучний інтелект', en: 'Artificial Intelligence' },
    'продукти харчування': { ua: 'Продукти харчування', en: 'Food & Beverage' },
    'роздрібна торг.': { ua: 'Роздрібна торг.', en: 'Retail' },
    'медіа': { ua: 'Медіа', en: 'Media' },
    'стрімінг': { ua: 'Стрімінг', en: 'Streaming' },
  };
  var sv = sector.toLowerCase();
  var found = map[sv];
  // Fully bidirectional: a sector stored in ANY language (a canonical English label
  // like "Financial Services", or a UA/FR value that isn't itself a key) still
  // resolves — otherwise switching the UI language left it untranslated.
  if (!found) { for (var k in map) { if (map[k].en.toLowerCase() === sv || map[k].ua.toLowerCase() === sv) { found = map[k]; break; } } }
  // Reverse-map a sector STORED in French (watchlist saved during FR analysis).
  if (!found) { for (var kf in SECTOR_FR) { if (SECTOR_FR[kf].toLowerCase() === sv) { found = map[kf.toLowerCase()]; break; } } }
  // Last resort — the AI returned a VARIANT not exactly on the enum (e.g. "Logistics
  // & Transportation", "Oil & Gas Exploration"). Snap it to the known sector whose
  // canonical name it contains; longest match wins ("Oil & Gas" beats "Oil"). Keeps
  // every sector translatable even when the model deviates from the list.
  if (!found) {
    var bestLen = 0;
    for (var kk in map) {
      var kEn = map[kk].en.toLowerCase();
      if (kEn.length >= 4 && kEn.length > bestLen && sv.indexOf(kEn) >= 0) { found = map[kk]; bestLen = kEn.length; }
    }
  }
  var en = found ? found.en : sector;
  if (lang === 'fr') return SECTOR_FR[en] || en; // AI's own FR sector passes through
  return found ? (found[lang] || found.en) : en;
}

function finish(ticker, data, cachedAt) {
  currentAbort = null;
  document.getElementById('stop-btn').style.display = 'none';
  document.getElementById('analyze-btn').style.display = 'block';
  currentData = data;
  addHistory(ticker, data);
  renderResult(ticker, data, cachedAt);
  fetchRealChart(ticker, data.color);
  fetchSocialBuzz(ticker);
  fetchCalendar(ticker);
  syncWatchlistMeta(ticker, data, true); // heal this ticker's watchlist tile (sector/verdict) if listed
}

// Upcoming events (next earnings + dividend) — a retention driver ("reports in
// 3 days"). Worker /calendar (Yahoo, cached 1h, no AI). Fail-silent: no events →
// the row stays hidden. Guarded on currentTicker so a slow reply for an old
// ticker never paints over a newer analysis.
function fetchCalendar(ticker) {
  var reqT = ticker;
  var el = document.getElementById('r-calendar');
  if (el) el.classList.add('is-hidden');
  fetch(WORKER_URL + '/calendar?ticker=' + encodeURIComponent(ticker))
    .then(function (r) { return r.json(); })
    .then(function (c) { if (currentTicker === reqT) renderCalendar(c); })
    .catch(function () {});
}

function renderCalendar(c) {
  var el = document.getElementById('r-calendar');
  if (!el) return;
  el.classList.add('is-hidden');
  if (!c || c.error) return;
  var parts = [];
  var now = Date.now() / 1000;
  // Earnings — only when upcoming (and within ~2 months, else it's noise/stale).
  // All interpolated values are numbers/dates → safe for innerHTML.
  if (c.earningsDate) {
    var days = Math.round((c.earningsDate - now) / 86400);
    if (days >= 0 && days <= 75) {
      var when = days === 0 ? L('сьогодні', 'today', "aujourd'hui")
        : days === 1 ? L('завтра', 'tomorrow', 'demain')
        : L('через ' + days + ' дн', 'in ' + days + 'd', 'dans ' + days + 'j');
      var cls = days <= 7 ? 'ev-soon' : 'ev-earn'; // imminent → highlighted
      var eps = (c.epsEstimate != null) ? ' · EPS ' + Number(c.epsEstimate).toFixed(2) : '';
      parts.push('<span class="' + cls + '">📅 ' + L('Звіт', 'Earnings', 'Résultats') + ' ' + when + eps + '</span>');
    }
  }
  // Dividend — yield + ex-date (localized short date).
  if (c.dividendYield != null && c.dividendYield > 0) {
    var yld = (Number(c.dividendYield) * 100).toFixed(2) + '%';
    var ex = '';
    if (c.exDividendDate) {
      var d = new Date(Number(c.exDividendDate) * 1000);
      if (!isNaN(d.getTime())) ex = ' · ' + L('відс.', 'ex', 'dét.') + ' ' + d.toLocaleDateString(L('uk-UA', 'en-US', 'fr-FR'), { month: 'short', day: 'numeric' });
    }
    parts.push('<span class="ev-div">💵 ' + L('Дивіденд', 'Dividend', 'Dividende') + ' ' + yld + ex + '</span>');
  }
  if (!parts.length) return;
  el.innerHTML = parts.join(' <span class="social-sep">·</span> ');
  el.classList.remove('is-hidden');
}

// Reddit "buzz" signal (worker /social → ApeWisdom). A bonus social-proof row;
// failures are silent since it's non-essential. Guarded on currentTicker so a
// slow response for an old ticker never paints over a newer analysis.
function fetchSocialBuzz(ticker) {
  var reqT = ticker;
  var el = document.getElementById('r-social');
  if (el) el.classList.add('is-hidden'); // hide until we know
  fetch(WORKER_URL + '/social?ticker=' + encodeURIComponent(ticker))
    .then(function (r) { return r.json(); })
    .then(function (s) { if (currentTicker === reqT) renderSocial(s); })
    .catch(function () {});
}

function renderSocial(s) {
  var el = document.getElementById('r-social');
  if (!el) return;
  // Toggle visibility via a class — .social-row owns `display:flex` in CSS, so we
  // never set inline display (an inline display:block once overrode the flex and
  // killed the gap, collapsing the words together — Pylyp). Gemini's suggestion.
  el.classList.remove('is-hidden');
  if (!s || !s.found) {
    el.innerHTML =
      '<span class="social-label">💬 ' + L('Соцмережі', 'Social', 'Réseaux') + '</span>' +
      '<span class="social-quiet">' + L('Низька активність на Reddit зараз', 'Low Reddit buzz right now', 'Faible activité Reddit') + '</span>';
    return;
  }
  // All interpolated values are numbers from the worker JSON — safe for innerHTML.
  var mom = '';
  if (s.momentum != null && s.momentum !== 0) {
    var up = s.momentum > 0;
    mom = '<span class="social-mom" style="color:' + (up ? 'var(--green)' : 'var(--red)') + '">' +
      (up ? '▲ +' : '▼ ') + s.momentum + '% 24' + L('г', 'h', 'h') + '</span>';
  }
  el.innerHTML =
    '<span class="social-label">🔥 ' + L('Reddit-хайп', 'Reddit buzz', 'Buzz Reddit') + '</span>' +
    '<span class="social-rank">#' + s.rank + ' ' + L('у тренді', 'trending', 'tendance') + '</span>' +
    '<span class="social-sep">·</span>' +
    '<span>' + s.mentions + ' ' + L('згадок', 'mentions', 'mentions') + '</span>' + mom;
}

// Freshness stamp under the header (Gemini's council idea): so the user knows how
// current the AI verdict is and never acts on stale data. `revalidating` shows a
// subtle "refreshing…" while the SWR background call is in flight.
function renderFreshness(cachedAt, revalidating) {
  var el = document.getElementById('r-fresh');
  if (!el) return;
  if (!cachedAt) { el.style.display = 'none'; return; }
  var t = new Date(cachedAt);
  var hhmm = ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2);
  var txt = L('Актуально на ', 'As of ', 'À jour au ') + hhmm;
  if (revalidating) txt += L(' · оновлюється…', ' · refreshing…', ' · actualisation…');
  el.textContent = txt;
  el.style.display = 'block';
}

function showError(msg) {
  currentAbort = null;
  document.getElementById('stop-btn').style.display = 'none';
  document.getElementById('analyze-btn').style.display = 'block';
  document.getElementById('loading-state').style.display = 'none';
  document.getElementById('empty-state').style.display = 'block';
  // Show inline error (empty-text was removed in redesign)
  var errEl = document.getElementById('inline-error');
  if (!errEl) {
    errEl = document.createElement('div');
    errEl.id = 'inline-error';
    errEl.style.cssText = 'background:var(--red-dim);border:1px solid rgba(248,113,113,0.3);border-radius:8px;padding:8px 12px;margin-bottom:10px;font-family:var(--mono);font-size:11px;color:var(--red)';
    var emptyState = document.getElementById('empty-state');
    emptyState.insertBefore(errEl, emptyState.firstChild);
  }
  errEl.textContent = '⚠ ' + msg;
  errEl.style.display = 'block';
  setTimeout(function() { if (errEl) errEl.style.display = 'none'; }, 6000);
}

// ── Render ────────────────────────────────────────────────────────────────────
function renderResult(ticker, d, cachedAt) {
  document.getElementById('loading-state').style.display = 'none';
  document.getElementById('result').style.display = 'block';
  renderFreshness(cachedAt || Date.now());
  document.getElementById('r-ticker').textContent = ticker;
  document.getElementById('r-sector').textContent = normalizeSector(etfSector(ticker, d.sector), lang);
  document.getElementById('r-risk').textContent = d.risk;
  document.getElementById('r-trend').textContent = d.trend;
  document.getElementById('r-for').textContent = d.forWho;
  document.getElementById('r-what').textContent = d.what;
  document.getElementById('r-risks').textContent = d.risks;
  document.getElementById('r-forecast').textContent = d.forecast;
  document.getElementById('r-conclusion').textContent = d.conclusion;
  var vEl = document.getElementById('r-verdict');
  vEl.textContent = d.verdict; vEl.className = 'verdict-pill ' + pillClass(d.color);
  var sMap = {
    green:  'background:var(--green-dim);border:1px solid var(--green-border);color:var(--green)',
    yellow: 'background:var(--yellow-dim);border:1px solid var(--yellow-border);color:var(--yellow)',
    red:    'background:var(--red-dim);border:1px solid var(--red-border);color:var(--red)',
    blue:   'background:var(--blue-dim);border:1px solid var(--blue-border);color:var(--blue)',
  };
  var colorStyle = sMap[d.color] || sMap.blue;
  document.getElementById('r-conclusion-box').style.cssText = colorStyle;
  // Forecast block also matches verdict color (was hardcoded green before)
  document.getElementById('r-forecast-box').style.cssText = colorStyle;
  renderAnalysts(d.analysts);
  renderAnalystTargets(currentTicker);
  resetTradingView(); // collapse any prior ticker's full chart
  drawChartSimulated(d.dir, d.color); // placeholder until real candle data loads
  updateWatchBtn();
}

// Wall-Street analyst consensus — a compact stacked bar (buy/hold/sell) + counts.
// Hidden when there are no ratings (crypto, foreign, or Finnhub had none).
function renderAnalysts(a) {
  var el = document.getElementById('r-analysts');
  if (!el) return;
  var total = a ? (a.strongBuy + a.buy + a.hold + a.sell + a.strongSell) : 0;
  if (!a || total <= 0) {
    // No Wall-Street coverage (ETF, index, crypto, foreign/penny) — say so plainly
    // so the missing bar isn't mistaken for a broken feature (Pylyp: SPY/SAU).
    el.style.display = 'block';
    el.innerHTML =
      '<div style="font-family:var(--mono);font-size:9px;letter-spacing:0.08em;text-transform:uppercase;color:var(--muted);margin-bottom:3px">' +
        L('Аналітики', 'Analysts', 'Analystes') + '</div>' +
      '<div style="font-size:11px;color:var(--dim)">' +
        L('Немає покриття аналітиками для цього інструмента', 'No analyst coverage for this instrument', "Aucune couverture d'analystes pour cet instrument") + '</div>';
    return;
  }
  var buy = a.strongBuy + a.buy, hold = a.hold, sell = a.sell + a.strongSell;
  var pc = function (n) { return (n / total * 100).toFixed(0); };
  var lbl = L('Аналітики', 'Analysts', 'Analystes');
  var buyT = L('купувати', 'buy', 'acheter'), holdT = L('тримати', 'hold', 'conserver'), sellT = L('продавати', 'sell', 'vendre');
  el.style.display = 'block';
  el.innerHTML =
    '<div style="font-family:var(--mono);font-size:9px;letter-spacing:0.08em;text-transform:uppercase;color:var(--muted);margin-bottom:4px">' +
      lbl + ' · ' + total + '</div>' +
    '<div style="display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--surface3)">' +
      (buy  ? '<div style="width:' + pc(buy)  + '%;background:var(--green)"></div>' : '') +
      (hold ? '<div style="width:' + pc(hold) + '%;background:var(--muted)"></div>' : '') +
      (sell ? '<div style="width:' + pc(sell) + '%;background:var(--red)"></div>' : '') +
    '</div>' +
    '<div style="display:flex;gap:12px;margin-top:5px;font-family:var(--mono);font-size:10px">' +
      '<span style="color:var(--green)">' + buy + ' ' + buyT + '</span>' +
      '<span style="color:var(--muted)">' + hold + ' ' + holdT + '</span>' +
      '<span style="color:var(--red)">' + sell + ' ' + sellT + '</span>' +
    '</div>';
}

// Price target + latest per-firm actions under the analyst bar. Non-blocking:
// the core analysis renders first, this fills in from /analysts (edge-cached 1h)
// and silently stays hidden when there's no coverage or the call fails.
function renderAnalystTargets(ticker) {
  var host = document.getElementById('r-analysts');
  if (!host || !ticker) return;
  var old = document.getElementById('r-analyst-targets');
  if (old) old.remove();
  fetch(WORKER_URL + '/analysts?ticker=' + encodeURIComponent(ticker))
    .then(function(r) { return r.ok ? r.json() : null; })
    .then(function(a) {
      if (!a || ticker !== currentTicker) return; // user moved on to another ticker
      var pt = a.priceTarget, acts = (a.actions || []).slice(0, 4);
      if (!pt && !acts.length) return;
      var esc = function(x) { return String(x == null ? '' : x).replace(/[&<>"']/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
      var n = function(v, d) { return v == null ? '—' : Number(v).toFixed(d == null ? 2 : d); };
      var cur = pt && pt.currency && pt.currency !== 'USD' ? ' ' + pt.currency : '';
      var lab = 'font-family:var(--mono);font-size:9px;letter-spacing:0.08em;text-transform:uppercase;color:var(--muted)';
      var html = '<div id="r-analyst-targets" style="margin-top:8px">';
      if (pt) {
        var up = pt.upsidePct;
        html += '<div style="display:flex;gap:14px;flex-wrap:wrap;font-family:var(--mono);font-size:11px">' +
          '<div><div style="' + lab + '">' + L('Ціль 12 міс', '12-mo target', 'Objectif 12 m') + '</div><b>' + n(pt.mean) + cur + '</b></div>' +
          (up != null ? '<div><div style="' + lab + '">' + L('Потенціал', 'Upside', 'Potentiel') + '</div><b style="color:var(' + (up >= 0 ? '--green' : '--red') + ')">' + (up >= 0 ? '+' : '') + n(up, 1) + '%</b></div>' : '') +
          '<div><div style="' + lab + '">' + L('Мін / макс', 'Low / high', 'Min / max') + '</div><b>' + n(pt.low, 0) + ' / ' + n(pt.high, 0) + '</b></div>' +
        '</div>';
      }
      if (acts.length) {
        var ACT = { up: L('↑ підвищив', '↑ upgrade', '↑ relève'), down: L('↓ знизив', '↓ downgrade', '↓ abaisse'), init: L('★ новий', '★ initiated', '★ initie'), main: '=', reit: '=' };
        html += '<div style="' + lab + ';margin:8px 0 3px">' + L('Останні рішення банків', 'Latest analyst actions', 'Dernières actions des analystes') + '</div>' +
          acts.map(function(x) {
            return '<div style="font-size:11px;line-height:1.5;color:var(--dim)"><span style="font-family:var(--mono);color:var(--muted)">' + esc(x.date) + '</span> <b style="color:var(--text)">' + esc(x.firm) + '</b> ' +
              esc(ACT[x.action] || x.action) + ' ' + esc(x.to) +
              (x.priceTarget ? ' · ' + L('ціль', 'target', 'objectif') + ' ' + n(x.priceTarget, 0) + (x.priorPriceTarget ? ' (' + n(x.priorPriceTarget, 0) + ')' : '') : '') + '</div>';
          }).join('');
      }
      html += '</div>';
      host.style.display = 'block';
      host.insertAdjacentHTML('beforeend', html);
    })
    .catch(function() { /* optional enrichment — never break the analysis */ });
}

// Chart functions (drawChartLine, fetchRealChart, drawChartFromPrices,
// drawChartSimulated, drawSpark, CHART_COLORS) live in popup-charts.js,
// loaded before this file — they share the global scope.


// Мини-сервер: отдаёт UI и /api/stats. Ключ AFFISE_API_KEY живёт только здесь.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
// .env без зависимостей
try { for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) { const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2]; } } catch {}
const PASSWORD = process.env.DASH_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const sha = x => crypto.createHash('sha256').update(x).digest();
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
const makeToken = () => { const exp = Date.now() + 30 * 864e5; return exp + '.' + sign('s' + exp); };
const okToken = t => { const [exp, sig] = (t || '').split('.'); return !!sig && +exp > Date.now() && sig.length === 64 && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign('s' + exp))); };
const cookieOf = req => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).map(c => c.split(/=(.*)/s).slice(0, 2)));
const tries = new Map(); // ip -> [время попыток]
const LOGIN = err => `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#0a0a0a"><title>Вход</title><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><link rel="manifest" href="/manifest.webmanifest"><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0b0c radial-gradient(700px 350px at 80% -80px,rgba(255,106,26,.16),transparent);color:#F2F4F8;font:15px Inter,system-ui,sans-serif}form{width:min(360px,92vw);background:#131313;border:1px solid #242424;border-radius:16px;padding:28px;display:flex;flex-direction:column;gap:14px}h1{margin:0;font-size:20px}input{background:#0b0b0c;color:#F2F4F8;border:1px solid rgba(255,255,255,.12);border-radius:10px;padding:12px;font:inherit;font-size:16px}button{border:0;border-radius:10px;padding:12px;font:inherit;font-weight:600;color:#fff;background:linear-gradient(180deg,#FF7A2E,#F25C05);cursor:pointer}.e{color:#ff8a6a;font-size:13px;min-height:16px}</style></head><body><form method="post" action="/login"><img src="/icon-192.png" alt="" width="64" height="64" style="align-self:center;filter:drop-shadow(0 8px 16px rgba(40,70,200,.45))"><h1 style="text-align:center">Статистика ProfitCash</h1><input type="password" name="password" placeholder="Пароль" autocomplete="current-password" autofocus required><div class="e">${err || ''}</div><button>Войти</button></form></body></html>`;
const PORT = process.env.PORT || 3000;
const KEY = process.env.AFFISE_API_KEY || '';

const { statsResponse, CONFIG, days } = require('./demo.js');
const ga = require('./ga.js');

// --- Affise API (поля сверены с кабинетом: хосты = traffic.uniq, клики = traffic.raw,
// конверсии = actions.total.count, «Итого» = actions.total.revenue) ---
const BASE = process.env.AFFISE_BASE || 'https://api-profitcash.affise.com';
const TZ = process.env.TIMEZONE || 'Indian/Kerguelen';
// Приложения опубликованы 24.11.2026; всё, что раньше, — тестовый трафик, поэтому начало периода обрезается снизу
const START = process.env.STATS_START || '2026-11-24';
const fromFloor = f => (f && f < START ? START : f);
// Скачивания считаем с того дня, когда приложения реально появились в магазине
const INSTALLS_START = process.env.INSTALLS_START || '2026-11-24';
// Откуда брать скачивания: play — отчёты Google Play (точно, но с задержкой в несколько дней), ga4 — первые запуски (сразу, но приблизительно)
const INSTALLS_SOURCE = (process.env.INSTALLS_SOURCE || 'ga4').toLowerCase();
const instFloor = f => { const x = fromFloor(f); return x && x < INSTALLS_START ? INSTALLS_START : x; };
// Страны, которые не учитываем вообще (эмулятор разработчика). EXCLUDE_COUNTRIES= пусто — считать все.
const EXCL = new Set((process.env.EXCLUDE_COUNTRIES !== undefined ? process.env.EXCLUDE_COUNTRIES : 'LK,RU').split(',').map(x => x.trim().toUpperCase()).filter(Boolean));
const skipC = c => EXCL.has(String(c || '').toUpperCase());
const ZERO = { hosts: 0, clicks: 0, conversions: 0, declined: 0, amount: 0 };
const addS = (a, b) => ({ hosts: a.hosts + b.hosts, clicks: a.clicks + b.clicks, conversions: a.conversions + b.conversions, declined: a.declined + b.declined, amount: r4(a.amount + b.amount) });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function aget(pathname, params) {
  const url = BASE + pathname + '?' + params.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(url, { headers: { 'API-Key': KEY }, signal: AbortSignal.timeout(20000) });
      if (r.status === 401 || r.status === 403) throw Object.assign(new Error('Affise отклонил ключ (доступ запрещён)'), { code: 'access', final: true });
      if (r.status === 429 || r.status >= 500) throw Object.assign(new Error('Affise: ошибка ' + r.status), { code: r.status === 429 ? 'rate_limit' : 'upstream' });
      if (!r.ok) throw Object.assign(new Error('Affise: ошибка ' + r.status), { code: 'upstream', final: true });
      return await r.json();
    } catch (e) {
      last = e.code ? e : Object.assign(new Error('Сетевая ошибка при обращении к Affise'), { code: 'network' });
      if (last.final) break;
      await sleep(400 * 2 ** i);
    }
  }
  throw last;
}
async function allPages(pathname, params) {
  const out = []; let page = 1;
  for (;;) {
    const j = await aget(pathname, [...params, ['limit', 500], ['page', page]]);
    if (j.status !== 1) throw Object.assign(new Error('Affise вернул статус ' + j.status), { code: 'upstream' });
    out.push(...j.stats);
    if (out.length >= (j.pagination?.total_count ?? out.length) || !j.stats.length) return out;
    page++;
  }
}
const num = x => Number(x) || 0, r4 = x => Math.round(x * 1e4) / 1e4;
const norm = s => ({ hosts: num(s.traffic?.uniq), clicks: num(s.traffic?.raw), conversions: num(s.actions?.total?.count), declined: num(s.actions?.declined?.count), amount: r4(num(s.actions?.total?.revenue)) });
const cache = new Map();
async function cached(key, fn, ttl = 15000) {
  const c = cache.get(key); if (c && Date.now() - c.t < ttl) return c.v;
  const v = await fn(); cache.set(key, { t: Date.now(), v }); return v;
}
// Курсы валют Affise: rate = единиц валюты за 1 USD (USD = 1)
async function getRates() {
  return cached('rates', async () => {
    const out = { USD: 1 };
    try {
      const j = await aget('/3.0/currencies', []);
      for (const c of Object.values(j.currencies || {})) if (c && c.code && c.rate) out[String(c.code).toUpperCase()] = Number(c.rate);
    } catch (e) {
      const j = await aget('/3.0/admin/currency', []);
      for (const [k, v] of Object.entries(j.quotes || {})) out[k.toUpperCase()] = Number(v);
    }
    return out;
  }, 3600000);
}
const toUsd = (amount, code, rates) => { const r = rates[String(code).toUpperCase()]; return r ? amount / r : null; };
async function fetchBalance() {
  const [j, rates] = await Promise.all([aget('/3.0/balance', []), getRates()]);
  const b = j.balance || {};
  const conv = o => { let usd = 0; const parts = []; for (const [c, v] of Object.entries(o || {})) { const n = num(v); if (!n) continue; const u = toUsd(n, c, rates); if (u === null) continue; usd += u; parts.push({ code: c.toUpperCase(), amount: r4(n), usd: r4(u), rate: c.toUpperCase() === 'USD' ? 1 : r4(u / n) }); } return { usd: r4(usd), parts }; };
  const a = conv(b.available), t = a.parts.length ? a : conv(b.balance), h = conv(b.hold); // «Баланс» = доступно к выводу (поле balance Affise расходится с кабинетом)
  return { total: { USD: t.usd }, available: { USD: a.usd }, hold: h.usd ? { USD: h.usd } : {}, parts: t.parts };
}
// Трафик по приложениям: приложения передают своё имя в sub1 ссылки оффера
async function sources(from, to) {
  const base = [['filter[date_from]', from], ['filter[date_to]', to], ['timezone', TZ]];
  return cached(['src', from, to].join('|'), async () => {
    const [bySrc, bySO, bySC, bySOC] = await Promise.all([
      allPages('/3.0/stats/custom', [...base, ['slice[]', 'sub1']]),
      allPages('/3.0/stats/custom', [...base, ['slice[]', 'sub1'], ['slice[]', 'offer']]).catch(() => []),
      allPages('/3.0/stats/custom', [...base, ['slice[]', 'sub1'], ['slice[]', 'country']]).catch(() => []),
      allPages('/3.0/stats/custom', [...base, ['slice[]', 'sub1'], ['slice[]', 'offer'], ['slice[]', 'country']]).catch(() => []),
    ]);
    const oc = {};
    for (const x of bySOC) {
      const c = String(x.slice.country || '').toUpperCase(), n = norm(x);
      if (!x.slice.offer || !/^[A-Z]{2}$/.test(c) || skipC(c) || !(n.hosts || n.clicks)) continue;
      ((oc[String(x.slice.sub1 || '').trim().toLowerCase() + '|' + x.slice.offer.id] ||= [])).push({ code: c, hosts: n.hosts, clicks: n.clicks });
    }
    const cty = {};
    for (const x of bySC) {
      const k = String(x.slice.sub1 || '').trim().toLowerCase(), c = String(x.slice.country || '').toUpperCase(), n = norm(x);
      if (!/^[A-Z]{2}$/.test(c) || skipC(c) || !(n.hosts || n.clicks)) continue;
      (cty[k] ||= []).push({ code: c, hosts: n.hosts, clicks: n.clicks, conversions: n.conversions, amount: n.amount });
    }
    const hide = new Set((process.env.HIDE_OFFERS !== undefined ? process.env.HIDE_OFFERS : '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
    const inner = {};
    const innerAgg = {};
    for (const x of (EXCL.size && bySOC.length ? bySOC : bySO)) {
      const k = String(x.slice.sub1 || '').trim().toLowerCase(), n = norm(x);
      if (!x.slice.offer || skipC(x.slice.country)) continue;
      const ot = x.slice.offer.title.replace(/\[ /g, '[').replace(/ \]/g, ']');
      if (hide.has(String(x.slice.offer.id).toLowerCase()) || hide.has(ot.toLowerCase())) continue;
      const key = k + '|' + x.slice.offer.id, cur = innerAgg[key] || { k, id: String(x.slice.offer.id), title: ot, ...ZERO };
      innerAgg[key] = { ...cur, ...addS(cur, n) };
    }
    for (const v of Object.values(innerAgg)) {
      if (!(v.hosts || v.clicks || v.conversions)) continue;
      (inner[v.k] ||= []).push({ id: v.id, title: v.title, hosts: v.hosts, clicks: v.clicks, conversions: v.conversions, declined: v.declined, amount: v.amount, countries: (oc[v.k + '|' + v.id] || []).sort((a, b) => b.clicks - a.clicks) });
    }
    const map = {};
    for (const x of (EXCL.size && bySC.length ? bySC : bySrc)) {
      const k = String(x.slice.sub1 || '').trim().toLowerCase(), n = norm(x);
      if (skipC(x.slice.country)) continue;
      const m = map[k] ||= { sub1: k, ...ZERO };
      Object.assign(m, addS(m, n));
    }
    const sources = Object.values(map).filter(m => m.sub1 && (m.hosts || m.clicks || m.conversions || m.amount))
      .map(m => ({ ...m, countries: (cty[m.sub1] || []).sort((a, b) => b.clicks - a.clicks || b.hosts - a.hosts), offers: (inner[m.sub1] || []).sort((a, b) => b.amount - a.amount || b.clicks - a.clicks) }))
      .sort((a, b) => b.amount - a.amount || b.clicks - a.clicks);
    const sp = srcApps();
    // Размеченные приложения показываем и без трафика (нулевые карточки)
    for (const k of Object.keys(sp)) if (!sources.some(x => x.sub1 === k)) sources.push({ sub1: k, hosts: 0, clicks: 0, conversions: 0, amount: 0, countries: [], offers: [] });
    for (const x of sources) if (sp[x.sub1]) x.pkg = sp[x.sub1];
    // Название и страна для меток без приложения в Google Play: метка=Название|ISO2
    const sm = Object.fromEntries((process.env.SRC_META !== undefined ? process.env.SRC_META : 'pesomatch=PesoMatch fast loan|PH|,axis=Axis Finance|ZA|,kitapeso=Kita Peso|PH|').split(',').map(x => x.trim().split('=')).filter(x => x[0] && x[1]).map(([k, v]) => [k, v.split('|')]));
    for (const x of sources) if (sm[x.sub1]) { x.title = sm[x.sub1][0]; x.country = (sm[x.sub1][1] || '').toUpperCase(); x.gaProperty = sm[x.sub1][2] || ''; }
    await Promise.all(sources.filter(x => x.gaProperty).map(async x => { try { x.gaCountries = await ga.countriesBetween(x.gaProperty, from, to); } catch (e) { x.gaCountries = []; x.gaError = e.message; } }));
    const inst = await appInstalls(instFloor(from), to).catch(() => null);
    if (inst) for (const x of sources) {
      const a = (inst.apps || []).find(p => p.key === x.sub1);
      if (a) { x.installs = (a.countries || []).reduce((s, c) => s + c.installs, 0); x.installsCountries = a.countries || []; x.installsSource = a.source || ''; }
    }
    return { demo: false, currency: 'USD', sources, installsFrom: instFloor(from), installsSource: inst && inst.source, updatedAt: new Date().toISOString() };
  }, 30000);
}

// Метка sub1 -> пакет в Google Play
const srcApps = () => Object.fromEntries((process.env.SRC_APPS !== undefined ? process.env.SRC_APPS : 'pesomatch=com.pesomatch.fastloan,axis=com.axisfinance.loanguideapp,kitapeso=com.kitapeso.budgettracker').split(',').map(x => x.trim().split('=')).filter(x => x[0] && x[1]));

// Установки приложений по странам: первые запуски (first_open) из GA4 по каждому приложению
async function appInstalls(from, to) {
  return cached('inst|' + from + '|' + to, async () => {
    const pkg = srcApps(), play = require('./play.js');
    const apps = await Promise.all(Object.keys(ga.APPS).map(async k => {
      const row = { key: k, title: ga.APPS[k].title, pkg: pkg[k] || '' };
      // Сначала настоящие установки из отчётов Google Play, и только если их нет — первые запуски из GA4
      if (row.pkg && INSTALLS_SOURCE !== 'ga4') {
        try {
          const r = await play.installsByCountry(row.pkg, from, to);
          if (r.countries.length) { row.countries = r.countries.filter(c => !skipC(c.code)); row.source = 'play'; row.column = r.column; row.last = r.last || ''; return row; }
        } catch (e) { row.playError = e.message; }
      }
      try { row.countries = (await ga.installsBetween(k, from, to)).filter(c => !skipC(c.code)); row.source = 'ga4'; }
      catch (e) { row.countries = []; row.error = e.message; }
      return row;
    }));
    return { apps, source: apps.some(a => a.source === 'play') ? 'play' : 'ga4', playLast: apps.map(a => a.last || '').sort().pop() || '', updatedAt: new Date().toISOString() };
  }, 60000);
}

// Прошлый период такой же длины — для сравнения на карточках. До START данных по приложениям нет
// (в аккаунте лежит чужой тестовый трафик за сентябрь–октябрь), поэтому окно обрезается снизу по START,
// а если от него ничего не остаётся — сравнивать не с чем.
const shiftDay = (d, k) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + k); return x.toISOString().slice(0, 10); };
function prevRange(from, to, start = START) {
  const curDays = days(from, to).length, pTo = shiftDay(from, -1), pFull = shiftDay(pTo, -(curDays - 1));
  if (pTo < start) return { available: false, reason: 'start', start, curDays };
  const pFrom = pFull < start ? start : pFull, pDays = days(pFrom, pTo).length;
  return { available: true, from: pFrom, to: pTo, days: pDays, curDays, partial: pDays < curDays };
}

async function affise(from, to, q) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) throw Object.assign(new Error('Некорректные даты'), { code: 'bad_request' });
  from = fromFloor(from);
  const offer = q.get('offer');
  const cty = /^[A-Za-z]{2}$/.test(q.get('country') || '') ? q.get('country').toUpperCase() : '';
  const base = [['filter[date_from]', from], ['filter[date_to]', to], ['timezone', TZ], ...(cty ? [['filter[country]', cty]] : [])];
  const balP = cached('bal', fetchBalance, 5000).catch(() => null);
  const catP = offersCatalog().catch(() => ({}));
  const ratesP = getRates().catch(() => ({ USD: 1 }));
  const today = new Date().toLocaleDateString('en-CA', { timeZone: TZ }); // сегодняшняя дата в часовом поясе кабинета
  const todayP = cached('today|' + today + '|' + cty, () => allPages('/3.0/stats/custom', [['filter[date_from]', today], ['filter[date_to]', today], ['timezone', TZ], ...(cty ? [['filter[country]', cty]] : []), ['slice[]', 'offer'], ...(EXCL.size ? [['slice[]', 'country']] : [])]), 15000)
    .then(st => { const m = {}; for (const x of st) { if (!x.slice.offer || skipC(x.slice.country)) continue; const id = String(x.slice.offer.id); m[id] = addS(m[id] || ZERO, norm(x)); } return m; }).catch(() => null);
  const data = await cached(['s', from, to, offer, cty].join('|'), async () => {
    const dayBase = [...(offer && offer !== 'all' ? [...base, ['filter[offer]', offer]] : base), ['slice[]', 'year'], ['slice[]', 'month'], ['slice[]', 'day']];
    const pv = prevRange(from, to);
    const [daily, byOff, byCountry, byCO, byDay, byPrev] = await Promise.all([
      allPages(EXCL.size ? '/3.0/stats/custom' : '/3.0/stats/getbydate', [...(offer && offer !== 'all' ? [...base, ['filter[offer]', offer]] : base), ...(EXCL.size ? [['slice[]', 'year'], ['slice[]', 'month'], ['slice[]', 'day'], ['slice[]', 'country']] : [])]),
      allPages('/3.0/stats/custom', [...base, ['slice[]', 'offer']]),
      allPages('/3.0/stats/custom', [...base, ['slice[]', 'country']]).catch(() => []),
      allPages('/3.0/stats/custom', [...base, ['slice[]', 'country'], ['slice[]', 'offer']]).catch(() => []),
      allPages('/3.0/stats/custom', [...dayBase, ['slice[]', 'country'], ['slice[]', 'sub1']]).catch(() => []),
      pv.available ? allPages('/3.0/stats/custom', [['filter[date_from]', pv.from], ['filter[date_to]', pv.to], ['timezone', TZ], ...(cty ? [['filter[country]', cty]] : []), ...(offer && offer !== 'all' ? [['filter[offer]', offer]] : []), ['slice[]', 'country']]).catch(() => null) : null,
    ]);
    // Итоги прошлого периода: суммируем по странам, исключённые пропускаем — как и в текущем периоде
    let prev = { ...pv };
    if (pv.available) {
      if (!byPrev) prev = { available: false, reason: 'error', curDays: pv.curDays };
      else { let a = ZERO; for (const x of byPrev) { if (skipC(x.slice.country)) continue; a = addS(a, norm(x)); } prev = { ...pv, ...a }; }
    }
    // Приложения и страны по дням: для колонки со значками в таблице
    const sp = srcApps(), mixA = {}, mixC = {};
    for (const s of byDay) {
      const d = s.slice, c = String(d.country || '').toUpperCase(), n = norm(s);
      if (skipC(c) || !(n.hosts || n.clicks)) continue;
      const k = `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
      const a = String(d.sub1 || '').trim().toLowerCase();
      { const m = (mixA[k] ||= {}); const e = (m[a] ||= { sub1: a, pkg: sp[a] || '', hosts: 0, clicks: 0 }); e.hosts += n.hosts; e.clicks += n.clicks; } // без метки sub1 — тоже строка, ключ ''
      if (/^[A-Z]{2}$/.test(c)) { const m = (mixC[k] ||= {}); const e = (m[c] ||= { code: c, hosts: 0, clicks: 0 }); e.hosts += n.hosts; e.clicks += n.clicks; }
    }
    const srt = o => Object.values(o || {}).sort((a, b) => b.clicks - a.clicks || b.hosts - a.hosts);
    const map = {};
    for (const s of daily) { const d = s.slice; if (skipC(d.country)) continue; const k = `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`; map[k] = addS(map[k] || ZERO, norm(s)); }
    const rows = days(from, to).map(date => ({ date, ...(map[date] || { hosts: 0, clicks: 0, conversions: 0, amount: 0 }), apps: srt(mixA[date]), countries: srt(mixC[date]) }));
    const offAgg = {};
    for (const s of (EXCL.size && byCO.length ? byCO : byOff)) {
      if (!s.slice.offer || skipC(s.slice.country)) continue;
      const id = String(s.slice.offer.id), cur = offAgg[id] || { id, title: s.slice.offer.title.replace(/\[ /g, '[').replace(/ \]/g, ']'), ...ZERO };
      offAgg[id] = { ...cur, ...addS(cur, norm(s)) };
    }
    const offers = Object.values(offAgg);
    // Трафик по странам: хосты/клики по стране + топ офферов внутри страны
    const cl = t => String(t || '').replace(/\[ /g, '[').replace(/ \]/g, ']');
    const inner = {};
    for (const x of byCO) { const c = String(x.slice.country || '').toUpperCase(), n = norm(x); if (!c || !x.slice.offer || !(n.hosts || n.clicks)) continue; (inner[c] ||= []).push({ id: String(x.slice.offer.id), title: cl(x.slice.offer.title), hosts: n.hosts, clicks: n.clicks }); }
    const geo = byCountry.map(x => ({ code: String(x.slice.country || '').toUpperCase(), ...norm(x) })).filter(g => /^[A-Z]{2}$/.test(g.code) && !skipC(g.code) && (g.hosts || g.clicks))
      .sort((a, b) => b.hosts - a.hosts || b.clicks - a.clicks).map(g => ({ ...g, offers: (inner[g.code] || []).sort((a, b) => b.hosts - a.hosts || b.clicks - a.clicks).slice(0, 4) }));
    return { demo: false, currency: 'USD', rows, offers, geo, prev, offersSource: 'affise', updatedAt: new Date().toISOString() };
  });
  const cat = await catP, rates = await ratesP;
  // Конверсии по офферам: когда заработано, подтверждено ли, выплачено ли
  const convs = await convList(from, to).catch(() => null);
  const byOffer = {};
  if (convs) for (const c of convs) {
    const cc = String(c.country || '').toUpperCase();
    if (skipC(cc) || (cty && cc !== cty)) continue;
    const rev = Number(c.revenue) || 0, cur = String(c.currency || 'USD').toUpperCase();
    const usd = cur === 'USD' ? rev : toUsd(rev, cur, rates);
    (byOffer[String(c.offer_id || (c.offer || {}).id || '')] ||= []).push({
      at: String(c.created_at || '').replace(' ', 'T'), status: String(c.status || ''), revenue: r4(rev), currency: cur,
      usd: usd === null ? null : r4(usd), hold: c.hold_date_expire || '', invoice: c.invoice_id || '', sub1: c.sub1 || '', country: cc,
    });
  }
  for (const l of Object.values(byOffer)) l.sort((a, b) => (a.at < b.at ? 1 : -1));
  // Скрытые офферы (названия или ID через запятую, регистр не важен). HIDE_OFFERS= пусто — показывать все.
  const hide = new Set((process.env.HIDE_OFFERS !== undefined ? process.env.HIDE_OFFERS : '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
  const hidden = o => hide.has(String(o.id).toLowerCase()) || hide.has(String(o.title || '').toLowerCase());
  data.offers = data.offers.filter(o => !hidden(o));
  data.geo = (data.geo || []).map(g => ({ ...g, offers: (g.offers || []).filter(o => !hidden(o)) }));
  return { ...data, convsOk: !!convs, offers: data.offers.map(o => ({ ...o, convs: byOffer[o.id] || [], countries: (cat[o.id] || {}).countries || [], payouts: ((cat[o.id] || {}).payouts || []).map(p => { if (p.type === 'percent' || p.currency === 'USD') return p; const u = toUsd(p.revenue, p.currency, rates); return u === null ? p : { ...p, usd: r4(u), rate: r4(u / p.revenue) }; }) })), balance: await balP, today, offersToday: await todayP };
}
// Часовые пояса стран — чтобы показывать «во сколько кликали» по местному времени страны,
// а не по времени кабинета. Для страны вне списка берём время кабинета и помечаем это в ответе.
const TZC = { PH: 'Asia/Manila', ZA: 'Africa/Johannesburg', IN: 'Asia/Kolkata', PK: 'Asia/Karachi', BD: 'Asia/Dhaka', LK: 'Asia/Colombo', NP: 'Asia/Kathmandu', MY: 'Asia/Kuala_Lumpur', ID: 'Asia/Jakarta', VN: 'Asia/Ho_Chi_Minh', TH: 'Asia/Bangkok', SG: 'Asia/Singapore', HK: 'Asia/Hong_Kong', CN: 'Asia/Shanghai', JP: 'Asia/Tokyo', KR: 'Asia/Seoul',
  KE: 'Africa/Nairobi', TZ: 'Africa/Dar_es_Salaam', UG: 'Africa/Kampala', NG: 'Africa/Lagos', GH: 'Africa/Accra', CI: 'Africa/Abidjan', SN: 'Africa/Dakar', CM: 'Africa/Douala', ZM: 'Africa/Lusaka', ZW: 'Africa/Harare', MZ: 'Africa/Maputo', BW: 'Africa/Gaborone', NA: 'Africa/Windhoek', ET: 'Africa/Addis_Ababa', EG: 'Africa/Cairo', MA: 'Africa/Casablanca', DZ: 'Africa/Algiers', TN: 'Africa/Tunis',
  MX: 'America/Mexico_City', CO: 'America/Bogota', PE: 'America/Lima', CL: 'America/Santiago', AR: 'America/Argentina/Buenos_Aires', BR: 'America/Sao_Paulo', US: 'America/Chicago', CA: 'America/Toronto',
  ES: 'Europe/Madrid', PT: 'Europe/Lisbon', GB: 'Europe/London', FR: 'Europe/Paris', DE: 'Europe/Berlin', IT: 'Europe/Rome', NL: 'Europe/Amsterdam', PL: 'Europe/Warsaw', UA: 'Europe/Kyiv', RU: 'Europe/Moscow', TR: 'Europe/Istanbul',
  KZ: 'Asia/Almaty', UZ: 'Asia/Tashkent', KG: 'Asia/Bishkek', AZ: 'Asia/Baku', GE: 'Asia/Tbilisi', AE: 'Asia/Dubai', QA: 'Asia/Qatar', SA: 'Asia/Riyadh', KW: 'Asia/Kuwait', IQ: 'Asia/Baghdad', JO: 'Asia/Amman', LB: 'Asia/Beirut', IL: 'Asia/Jerusalem', AU: 'Australia/Sydney', NZ: 'Pacific/Auckland' };
function tzShift(zone, dayISO) {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(new Date(dayISO + 'T12:00:00Z')).find(x => x.type === 'timeZoneName');
    const m = /GMT([+-])(\d{2}):(\d{2})/.exec(part ? part.value : '');
    return m ? (m[1] === '-' ? -1 : 1) * (+m[2] + +m[3] / 60) : null;
  } catch { return null; }
}
// Во сколько кликают и во сколько эти клики приносят деньги — по часам местного времени страны.
// Часы берём в UTC (slice[]=hour агрегирует час суток за весь период) и сдвигаем на пояс страны.
async function hoursByCountry(from, to) {
  return cached('hours|' + from + '|' + to, async () => {
    const st = await allPages('/3.0/stats/custom', [['filter[date_from]', from], ['filter[date_to]', to], ['timezone', 'UTC'], ['slice[]', 'hour'], ['slice[]', 'country']]);
    const mid = days(from, to)[Math.floor(days(from, to).length / 2)] || from;
    const map = {};
    for (const x of st) {
      const c = String(x.slice.country || '').toUpperCase();
      if (!/^[A-Z]{2}$/.test(c) || skipC(c)) continue;
      const n = norm(x);
      if (!(n.clicks || n.hosts || n.conversions)) continue;
      const row = map[c] || (map[c] = { code: c, zone: TZC[c] || '', shift: TZC[c] ? tzShift(TZC[c], mid) : null, hours: Array.from({ length: 24 }, () => ({ hosts: 0, clicks: 0, conversions: 0, amount: 0 })) });
      const sh = row.shift === null ? 0 : row.shift;
      const h = ((Math.round((Number(x.slice.hour) || 0) + sh)) % 24 + 24) % 24;
      const cell = row.hours[h];
      cell.hosts += n.hosts; cell.clicks += n.clicks; cell.conversions += n.conversions; cell.amount = r4(cell.amount + n.amount);
    }
    const rows = Object.values(map).map(r => {
      const t = r.hours.reduce((a, h) => ({ hosts: a.hosts + h.hosts, clicks: a.clicks + h.clicks, conversions: a.conversions + h.conversions, amount: r4(a.amount + h.amount) }), { hosts: 0, clicks: 0, conversions: 0, amount: 0 });
      return { ...r, local: r.shift !== null, ...t };
    }).sort((a, b) => b.amount - a.amount || b.clicks - a.clicks);
    return { rows, cabinetTz: TZ, updatedAt: new Date().toISOString() };
  }, 60000);
}
// Отдельные конверсии: дата, статус, удержание и номер счёта. В stats/custom этого нет —
// только суммы, поэтому для «когда заработано и выплачено ли» нужен stats/conversions.
// Внимание: у этого метода параметры без filter[...] — date_from/date_to как есть.
async function convList(from, to) {
  return cached('conv|' + from + '|' + to, async () => {
    const out = [];
    for (let page = 1; page <= 20; page++) {
      const j = await aget('/3.0/stats/conversions', [['date_from', from], ['date_to', to], ['limit', 500], ['page', page]]);
      const part = j.conversions || [];
      out.push(...part);
      const total = (j.pagination || {}).total_count || 0;
      if (!part.length || out.length >= total) break;
    }
    return out;
  }, 60000);
}
// Каталог офферов: страны оффера = страны из тарифов (payments) + двухбуквенные категории (ZA, IN, PH…)
async function offersCatalog() {
  return cached('catalog', async () => {
    const map = {}; let page = 1;
    for (;;) {
      const j = await aget('/3.0/partner/offers', [['limit', 100], ['page', page]]);
      for (const o of j.offers || []) {
        const set = new Set();
        (o.payments || []).forEach(p => { if (!p.country_exclude) (p.countries || []).forEach(c => /^[A-Za-z]{2}$/.test(c) && set.add(c.toUpperCase())); });
        (o.categories || []).forEach(c => /^[A-Z]{2}$/.test(c) && set.add(c));
        const seen = new Set(), payouts = [];
        (o.payments || []).forEach(p => {
          if (p.country_exclude) return;
          const r = Number(p.revenue) || 0, goal = String(p.title || p.goal || '').toUpperCase(), cur = String(p.currency || 'usd').toUpperCase(), k = [goal, r, cur, p.type].join('|');
          if (!seen.has(k)) { seen.add(k); payouts.push({ goal, revenue: r, currency: cur, type: p.type === 'percent' ? 'percent' : 'fixed' }); }
        });
        map[String(o.id)] = { countries: [...set], payouts };
      }
      if (!j.pagination || !j.pagination.next_page || !(j.offers || []).length) break;
      page = j.pagination.next_page;
    }
    return map;
  }, 600000);
}
async function offersList() {
  return cached('offers', async () => {
    const t = new Date().toISOString().slice(0, 10);
    const st = await allPages('/3.0/stats/custom', [['filter[date_from]', '2026-09-01'], ['filter[date_to]', t], ['timezone', TZ], ['slice[]', 'offer']]);
    return st.map(s => ({ id: String(s.slice.offer.id), title: s.slice.offer.title.replace(/\[ /g, '[').replace(/ \]/g, ']') }));
  }, 600000);
}

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const secure = req.headers['x-forwarded-proto'] === 'https';
  const authed = okToken(cookieOf(req).pc_session);
  if (u.pathname === '/login' && req.method === 'POST') {
    const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress, now = Date.now();
    const t = (tries.get(ip) || []).filter(x => now - x < 60000);
    let body = ''; for await (const c of req) { body += c; if (body.length > 2000) break; }
    const pw = new URLSearchParams(body).get('password') || '';
    res.setHeader('Cache-Control', 'no-store');
    if (t.length >= 5) { res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(LOGIN('Слишком много попыток. Подождите минуту.')); }
    if (!PASSWORD || !crypto.timingSafeEqual(sha(pw), sha(PASSWORD))) { t.push(now); tries.set(ip, t); res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(LOGIN(PASSWORD ? 'Неверный пароль' : 'Пароль не задан на сервере (DASH_PASSWORD)')); }
    res.writeHead(303, { Location: '/', 'Set-Cookie': `pc_session=${makeToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${secure ? '; Secure' : ''}` }); return res.end();
  }
  if (u.pathname === '/logout') { res.writeHead(204, { 'Set-Cookie': 'pc_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' }); return res.end(); }
  if (u.pathname === '/login') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(LOGIN()); }
  const PUBLIC = ['/manifest.webmanifest', '/sw.js', '/favicon-32.png', '/favicon-64.png', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/logo-glyph.png'];
  if (!authed && !PUBLIC.includes(u.pathname)) {
    if (u.pathname.startsWith('/api/')) return send(res, 401, { error: 'auth', message: 'Требуется вход' });
    res.writeHead(303, { Location: '/login' }); return res.end();
  }
  if (u.pathname === '/api/config') {
    if (!KEY) return send(res, 200, { ...CONFIG, start: START, hasKey: false });
    try { return send(res, 200, { ...CONFIG, start: START, hasKey: true, offers: await offersList() }); } catch (e) { return send(res, 200, { ...CONFIG, start: START, hasKey: true }); }
  }
  if (u.pathname === '/api/sources') {
    const from = u.searchParams.get('from'), to = u.searchParams.get('to');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) return send(res, 400, { error: 'bad_request', message: 'Некорректные даты' });
    if (!KEY) return send(res, 200, { demo: true, sources: [], updatedAt: new Date().toISOString() });
    try { return send(res, 200, { ...(await sources(fromFloor(from), to)), today: new Date().toLocaleDateString('en-CA', { timeZone: TZ }) }); } catch (e) { return send(res, 502, { error: e.code || 'upstream', message: e.message }); }
  }
  if (u.pathname === '/api/play') {
    try { return send(res, 200, await require('./play.js').getPlay()); }
    catch (e) { return send(res, 502, { error: e.code || 'upstream', message: e.message }); }
  }
  if (u.pathname.startsWith('/api/ga/')) {
    try { return send(res, 200, await ga.getApp(u.pathname.slice(8), +u.searchParams.get('days'))); }
    catch (e) { return send(res, e.code === 'not_found' ? 404 : 502, { error: e.code || 'upstream', message: e.message }); }
  }
  if (u.pathname === '/api/hours') {
    const from = u.searchParams.get('from'), to = u.searchParams.get('to');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) return send(res, 400, { error: 'bad_request', message: 'Некорректные даты' });
    try { return send(res, 200, await hoursByCountry(fromFloor(from), to)); }
    catch (e) { return send(res, 502, { error: e.code || 'upstream', message: e.message }); }
  }
  if (u.pathname === '/api/installs') {
    const from = u.searchParams.get('from'), to = u.searchParams.get('to');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) return send(res, 400, { error: 'bad_request', message: 'Некорректные даты' });
    try {
      const f = instFloor(from), pv = prevRange(f, to, INSTALLS_START);
      const cur = await appInstalls(f, to);
      let prev = { ...pv };
      if (pv.available) {
        // Скачивания прошлого периода — только итоги по приложениям, страны там не нужны
        try { const p = await appInstalls(pv.from, pv.to); prev = { ...pv, apps: Object.fromEntries(p.apps.map(a => [a.key, (a.countries || []).reduce((q, c) => q + c.installs, 0)])) }; }
        catch { prev = { available: false, reason: 'error', curDays: pv.curDays }; }
      }
      return send(res, 200, { ...cur, prev });
    }
    catch (e) { return send(res, 502, { error: e.code || 'upstream', message: e.message }); }
  }
  if (u.pathname === '/api/stats') {
    const q = u.searchParams, from = q.get('from'), to = q.get('to');
    if (q.get('fail') === 'network') return send(res, 502, { error: 'network', message: 'Сетевая ошибка при обращении к Affise API' });
    if (!KEY) { await new Promise(r => setTimeout(r, 500)); return send(res, 200, statsResponse(from, to, q.get('offer'))); }
    try { return send(res, 200, await affise(from, to, q)); } catch (e) { return send(res, 502, { error: e.code || 'upstream', message: e.message }); }
  }
  const rel = u.pathname === '/' ? 'index.html' : u.pathname.slice(1), file = path.join(__dirname, 'public', path.normalize(rel));
  if (!file.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(file)) { res.writeHead(404); return res.end('Not found'); }
  const T = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
  res.writeHead(200, { 'Content-Type': (T[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8' }); fs.createReadStream(file).pipe(res);
}).listen(PORT, () => console.log('http://localhost:' + PORT));

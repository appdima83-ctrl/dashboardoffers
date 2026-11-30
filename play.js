// Google Play Developer API (Android Publisher): статусы выпусков и отзывы. Только чтение.
// Служебный аккаунт приглашён в Play Console с правом «Просмотр информации о приложении».
const { accessToken, fail, listProperties } = require('./ga.js');
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const SCOPE_GCS = 'https://www.googleapis.com/auth/devstorage.read_only';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/';
// Пакеты приложений: PLAY_PACKAGES="com.a.b:Название,com.c.d:Другое"
const DEFAULTS = 'com.pesomatch.fastloan:PesoMatch fast loan,com.axisfinance.loanguideapp:Axis Finance,com.kitapeso.budgettracker:Kita Peso';
// Ручные пометки статуса (Google не отдаёт отклонения по API): PLAY_FLAGS="пакет=rejected,пакет=blocked". Пустое значение PLAY_FLAGS= отключает все.
const FLAG_TEXT = { rejected: 'Отклонено', blocked: 'Заблокировано', review: 'На проверке' };
const flags = () => Object.fromEntries((process.env.PLAY_FLAGS !== undefined ? process.env.PLAY_FLAGS : '').split(',').map(x => x.trim().split('=')).filter(([k, v]) => k && FLAG_TEXT[v]).map(([k, v]) => [k, { state: v, text: FLAG_TEXT[v] }]));
// Ручная дата последнего релиза (если версия на проверке и Google/Analytics её ещё не показывают): PLAY_RELEASED="пакет=ГГГГ-ММ-ДД,...". Используется, только если новее найденной даты.
const released = () => Object.fromEntries((process.env.PLAY_RELEASED !== undefined ? process.env.PLAY_RELEASED : '').split(',').map(x => x.trim().split('=')).filter(([k, v]) => k && /^\d{4}-\d{2}-\d{2}$/.test(v || '')));
// Скрыть дорожки вручную (Google не отдаёт паузу тестирования по API): PLAY_HIDE="пакет=дорожка,..." (alpha — «Закрытое тестирование»)
const hidden = () => new Set((process.env.PLAY_HIDE !== undefined ? process.env.PLAY_HIDE : '').split(',').map(x => x.trim()).filter(Boolean));
// Страна (ISO-2) приложения: PLAY_COUNTRIES="пакет=ZA,пакет=MX,..."
const COUNTRY_DEFAULT = 'com.pesomatch.fastloan=PH,com.kitapeso.budgettracker=PH,com.axisfinance.loanguideapp=ZA';
const countries = () => Object.fromEntries((process.env.PLAY_COUNTRIES !== undefined ? process.env.PLAY_COUNTRIES : COUNTRY_DEFAULT).split(',').map(x => x.trim().split('=')).filter(([k, v]) => k && /^[A-Za-z]{2}$/.test(v || '')).map(([k, v]) => [k, v.toUpperCase()]));
const packages = () => (process.env.PLAY_PACKAGES || DEFAULTS).split(',').map(x => x.trim()).filter(Boolean).map(x => { const [id, ...n] = x.split(':'); return { id: id.trim(), title: (n.join(':') || id).trim() }; });

async function pget(pkg, path, token, init = {}) {
  const go = () => fetch(API + pkg + path, { ...init, headers: { Authorization: 'Bearer ' + token, ...(init.headers || {}) }, signal: AbortSignal.timeout(20000) });
  let r; try { r = await go(); } catch { await new Promise(x => setTimeout(x, 500)); r = await go(); } // один повтор при сетевом сбое
  if (r.status === 204) return {};
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error((j.error && j.error.message) || ('Play API ' + r.status)), { status: r.status, gstatus: j.error && j.error.status });
  return j;
}
const STAT = { completed: 'Выпущен', inProgress: 'Раскатка', halted: 'Остановлен', draft: 'Черновик' };
const TRACK = { production: 'Production', beta: 'Открытое тестирование', alpha: 'Закрытое тестирование', internal: 'Внутреннее тестирование' };

// Что видят пользователи: публичная страница Google Play. 404 во всех проверенных странах = в магазине приложения нет.
const STORE_GL = ['US', 'MX', 'CO', 'ZA', 'IN'];
const storeCache = new Map();
async function storePage(pkg, gl) {
  const r = await fetch('https://play.google.com/store/apps/details?id=' + pkg + '&hl=en&gl=' + gl, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(20000) });
  if (r.status === 404) return { live: false };
  if (!r.ok) return { error: r.status };
  const html = await r.text(), m = html.match(/\[\[\["(\d+(?:\.\d+)+)"\]\]/);
  return { live: true, version: m ? m[1] : '', gl };
}
async function storeInfo(pkg) {
  const hit = storeCache.get(pkg); if (hit && Date.now() - hit.t < 600000) return hit.v;
  let v;
  try {
    const res = await Promise.all(STORE_GL.map(gl => storePage(pkg, gl).catch(() => ({ error: 'net' }))));
    const live = res.find(x => x.live);
    v = live || (res.every(x => x.live === false) ? { live: false } : { error: true });
  } catch { v = { error: true }; }
  if (!v.error) storeCache.set(pkg, { t: Date.now(), v });
  return v;
}
const vnum = x => String(x || '').match(/\d+(?:\.\d+)+/) ? String(x).match(/\d+(?:\.\d+)+/)[0].split('.').map(Number) : null;
const vcmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; };
// Автоматический статус Production: сравниваем выпуск из консоли с тем, что есть в магазине
function derive(out, store) {
  const prod = (out.find(t => t.track === 'production') || {}).releases || [], r = prod[0];
  if (!r) return { state: 'none', text: 'Нет выпуска', hint: 'В Production ничего не выпущено (только тестовые треки).' };
  if (r.status === 'halted') return { state: 'bad', text: 'Остановлен', hint: 'Раскатка остановлена в консоли.' };
  if (r.status === 'draft') return { state: 'idle', text: 'Черновик', hint: 'Выпуск создан, но не отправлен на проверку.' };
  if (store.error) return { state: 'idle', text: 'Не удалось проверить', hint: 'Страница магазина сейчас недоступна для проверки, повторите позже.', consoleVersion: r.name };
  if (!store.live) return { state: 'review', text: 'На проверке', hint: 'Выпуск есть в консоли, но в магазине приложения ещё нет (проверка Google или приложение снято с публикации).', consoleVersion: r.name };
  const cv = vnum(r.name), sv = vnum(store.version);
  if (cv && sv && vcmp(cv, sv) > 0) return { state: 'review', text: 'Обновление на проверке', hint: 'В консоли ' + r.name + ', в магазине пока ' + store.version + '.', storeVersion: store.version, consoleVersion: r.name };
  return { state: 'live', text: r.status === 'inProgress' && r.fraction ? 'Раскатка ' + Math.round(r.fraction * 100) + '%' : 'Опубликовано', hint: 'Версия в магазине' + (store.version ? ': ' + store.version : '') + ', совпадает с консолью.', storeVersion: store.version, consoleVersion: r.name };
}

// ---- Даты версий: когда версия впервые появилась у пользователей (по Google Analytics) ----
let gaMap = null, gaMapT = 0;
async function gaStreams() {
  if (gaMap && Date.now() - gaMapT < 3600000) return gaMap;
  const t = await accessToken(undefined), m = {};
  for (const p of await listProperties()) {
    const r = await fetch('https://analyticsadmin.googleapis.com/v1beta/properties/' + p.property + '/dataStreams', { headers: { Authorization: 'Bearer ' + t }, signal: AbortSignal.timeout(20000) });
    for (const s of (await r.json()).dataStreams || []) if (s.androidAppStreamData) m[s.androidAppStreamData.packageName] = { property: p.property, streamId: s.name.split('/').pop() };
  }
  gaMap = m; gaMapT = Date.now(); return m;
}
const verDates = new Map();
async function versionDates(pkg) {
  const hit = verDates.get(pkg); if (hit && Date.now() - hit.t < 1800000) return hit.v;
  let v = {};
  try {
    const m = (await gaStreams())[pkg];
    if (!m) v = { _err: 'нет потока Analytics для пакета (или нет доступа к свойству)' };
    if (m) {
      const t = await accessToken(undefined);
      const r = await fetch('https://analyticsdata.googleapis.com/v1beta/properties/' + m.property + ':runReport', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(25000),
        body: JSON.stringify({ dateRanges: [{ startDate: '730daysAgo', endDate: 'today' }], dimensions: [{ name: 'appVersion' }, { name: 'date' }], metrics: [{ name: 'activeUsers' }], dimensionFilter: { filter: { fieldName: 'streamId', stringFilter: { matchType: 'EXACT', value: m.streamId } } }, limit: 100000 }) });
      const rep = await r.json();
      if (!r.ok) v._err = 'Analytics: ' + (rep.error && rep.error.message || r.status);
      for (const row of rep.rows || []) {
        const ver = row.dimensionValues[0].value, d = row.dimensionValues[1].value, iso = d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8);
        if (Number(row.metricValues[0].value) > 0 && (!v[ver] || iso < v[ver])) v[ver] = iso;
      }
    }
  } catch (e) { v._err = 'Analytics: ' + e.message; }
  verDates.set(pkg, { t: Date.now(), v }); return v;
}
const cmpVer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };
// самая новая версия, замеченная в Analytics (если выше, чем в Play — релиз ещё на проверке или не виден через API)
// старт закрытого теста: самый ранний день появления версии в Analytics (приближённо); вручную — PLAY_TEST_START="пакет=ГГГГ-ММ-ДД,..."
const testStarts = () => Object.fromEntries((process.env.PLAY_TEST_START !== undefined ? process.env.PLAY_TEST_START : '').split(',').map(x => x.trim().split('=')).filter(([k, v]) => k && (v === 'wait' || /^\d{4}-\d{2}-\d{2}$/.test(v || ''))));
const firstSeen = dates => { let m = ''; for (const k of Object.keys(dates)) if (/^\d+(\.\d+)+$/.test(k) && dates[k] && (!m || dates[k] < m)) m = dates[k]; return m; };
const newestSeen = dates => { let best = null; for (const k of Object.keys(dates)) if (/^\d+(\.\d+)+$/.test(k) && (!best || cmpVer(k, best.version) > 0)) best = { version: k, date: dates[k] }; return best; };
const dateFor = (name, dates) => { for (const c of String(name || '').match(/\d+(?:\.\d+)+/g) || []) if (dates[c]) return dates[c]; return ''; };

// ---- Установки: из массовых отчётов Play Console (хранилище pubsite_prod_<ID аккаунта>); нужно право «скачивание массовых отчётов» ----
const DEVS = (process.env.PLAY_DEVELOPER_IDS || '9138419510909669287').split(',').map(x => x.trim()).filter(Boolean);
const instCache = new Map(); let instAccess = null, instError = null;
const ym = d => d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, '0');
async function gcsCsv(token, pkg, month, dev, kind = 'overview') {
  const obj = 'stats/installs/installs_' + pkg + '_' + month + '_' + kind + '.csv';
  const r = await fetch('https://storage.googleapis.com/storage/v1/b/pubsite_prod_' + dev + '/o/' + encodeURIComponent(obj) + '?alt=media', { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(20000) });
  if (r.status === 403 || r.status === 401) throw Object.assign(new Error('no_access'), { noAccess: true, status: r.status, body: (await r.text().catch(() => '')).slice(0, 300) });
  if (!r.ok) { if (r.status !== 404) instError = 'HTTP ' + r.status + ': ' + (await r.text().catch(() => '')).slice(0, 300); return []; }
  const buf = Buffer.from(await r.arrayBuffer()), txt = (buf[0] === 0xFF && buf[1] === 0xFE ? buf.toString('utf16le') : buf.toString('utf8')).replace(/^\uFEFF/, '');
  const lines = txt.split(/\r?\n/).filter(Boolean), head = lines[0].split(',').map(x => x.replace(/"/g, '').trim());
  return lines.slice(1).map(l => { const c = l.split(',').map(x => x.replace(/"/g, '').trim()); return Object.fromEntries(head.map((h, i) => [h, c[i]])); });
}
async function installsFor(pkg, token) {
  const hit = instCache.get(pkg); if (hit && Date.now() - hit.t < 3600000) return hit.v;
  let v = null, denied = false;
  try {
    const now = new Date(), prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    let rows = [];
    for (const dev of DEVS) {
      try { rows = [...(await gcsCsv(token, pkg, ym(prev), dev)), ...(await gcsCsv(token, pkg, ym(now), dev))]; } catch (e) { if (!e.noAccess) throw e; denied = true; instError = 'HTTP ' + (e.status || 403) + ': ' + (e.body || ''); }
      if (rows.length) break;
    }
    rows = rows.filter(r => r['Date']).sort((a, b) => a['Date'] < b['Date'] ? -1 : 1);
    const col = rows.length ? (['Active Device Installs', 'Current Device Installs', 'Total User Installs'].find(c => rows[rows.length - 1][c] !== undefined) || null) : null;
    if (col) { const cur = Number(rows[rows.length - 1][col]), old = rows.length > 28 ? Number(rows[rows.length - 29][col]) : null; v = { installs: cur, change: old ? Math.round((cur - old) / old * 100) : null, column: col, date: rows[rows.length - 1]['Date'] }; }
    instAccess = denied && !rows.length ? false : true;
  } catch (e) { if (e.noAccess) { instAccess = false; instError = 'HTTP ' + (e.status || 403) + ': ' + (e.body || ''); } else instError = e.message; }
  instCache.set(pkg, { t: Date.now(), v }); return v;
}

// Установки по странам за период из отчёта installs_<пакет>_<ГГГГММ>_country.csv
const COUNTRY_COLS = ['Daily Device Installs', 'Daily User Installs', 'Install events', 'Total User Installs'];
async function installsByCountry(pkg, from, to) {
  const token = await accessToken(undefined, SCOPE_GCS);
  const d0 = new Date(from + 'T00:00:00Z'), d1 = new Date(to + 'T00:00:00Z'), months = [];
  for (let d = new Date(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), 1)); d <= d1; d.setUTCMonth(d.getUTCMonth() + 1)) months.push(ym(d));
  let rows = [];
  for (const dev of DEVS) {
    const all = [];
    for (const m of months) all.push(...await gcsCsv(token, pkg, m, dev, 'country'));
    if (all.length) { rows = all; break; }
  }
  // Отчёты Play формируются с задержкой: запоминаем, по какой день они вообще есть
  const last = rows.reduce((a, r) => (r['Date'] && r['Date'] > a ? r['Date'] : a), '');
  rows = rows.filter(r => r['Date'] && r['Date'] >= from && r['Date'] <= to);
  const col = rows.length ? COUNTRY_COLS.find(c => rows[0][c] !== undefined) : null;
  if (!col) return { countries: [], column: null, last };
  const acc = {};
  for (const r of rows) {
    const c = String(r['Country'] || r['Country / region'] || r['Country/region'] || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(c)) continue;
    acc[c] = (acc[c] || 0) + (Number(r[col]) || 0);
  }
  return { countries: Object.entries(acc).filter(([, v]) => v > 0).map(([code, installs]) => ({ code, installs })).sort((a, b) => b.installs - a.installs), column: col, last };
}

async function oneApp(p, token, gcsToken) {
  try {
    // Чтение дорожек требует временной «правки» (так устроен API): создаём, читаем, сразу удаляем. Ничего не публикуется.
    const edit = await pget(p.id, '/edits', token, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    let tracks = [], icon = '', storeTitle = '';
    try {
      tracks = (await pget(p.id, '/edits/' + edit.id + '/tracks', token)).tracks || [];
      // иконка приложения из страницы в Play (первый доступный язык, предпочтительно en-US)
      try {
        const listingsAll = (await pget(p.id, '/edits/' + edit.id + '/listings', token)).listings || [];
        const langs = listingsAll.map(x => x.language).sort((a, b) => (b === 'en-US') - (a === 'en-US'));
        for (const lg of langs) { if (!storeTitle) { const L = (listingsAll.find(x => x.language === lg) || {}); storeTitle = L.title || ''; } const im = ((await pget(p.id, '/edits/' + edit.id + '/listings/' + lg + '/icon', token)).images || [])[0]; if (im && im.url) { icon = im.url; break; } }
      } catch {}
    }
    finally { pget(p.id, '/edits/' + edit.id, token, { method: 'DELETE' }).catch(() => {}); }
    const out = tracks.map(t => ({ track: t.track, name: TRACK[t.track] || ('Закрытое тестирование: ' + t.track), releases: (t.releases || []).filter(r => !hidden().has(p.id + '=' + t.track) && (t.track === 'production' || r.status !== 'halted')).map(r => ({ name: r.name || '', status: r.status, statusText: r.status === 'inProgress' && r.userFraction ? 'Раскатка ' + Math.round(r.userFraction * 100) + '%' : (STAT[r.status] || r.status), fraction: r.userFraction || null, versionCodes: r.versionCodes || [], notes: ((r.releaseNotes || [])[0] || {}).text || '' })) }));
    let reviews = [];
    try { reviews = ((await pget(p.id, '/reviews?maxResults=5', token)).reviews || []).map(r => { const c = ((r.comments || [])[0] || {}).userComment || {}; return { author: r.authorName || '', stars: c.starRating || 0, text: c.text || '', date: c.lastModified ? Number(c.lastModified.seconds) * 1000 : 0, version: c.appVersionName || '', device: (c.deviceMetadata || {}).productName || '' }; }); } catch {}
    const [store, dates, inst] = await Promise.all([storeInfo(p.id), versionDates(p.id), gcsToken ? installsFor(p.id, gcsToken) : null]);
    for (const t of out) for (const r of t.releases) r.date = dateFor(r.name, dates);
    return { id: p.id, title: storeTitle || p.title, ok: true, icon, tracks: out, reviews, status: derive(out, store), installs: inst, datesError: dates._err || null, newest: newestSeen(dates), testStart: testStarts()[p.id] === 'wait' ? 'wait' : (testStarts()[p.id] || firstSeen(dates) || '') };
  } catch (e) {
    const denied = e.status === 403 || e.status === 404;
    return { id: p.id, title: p.title, ok: false, error: denied ? 'no_access' : 'upstream', message: e.status === 403 && /has not been used|disabled/i.test(e.message) ? 'Google Play Android Developer API не включён в проекте Cloud' : denied ? 'Нет доступа: добавьте служебный аккаунт в Play Console и выдайте права на это приложение (или проверьте имя пакета)' : e.message };
  }
}
let cache = null;
async function getPlay() {
  if (cache && Date.now() - cache.t < 10000) return cache.v;
  const token = await accessToken(undefined, SCOPE);
  let gcs = null; try { gcs = await accessToken(undefined, SCOPE_GCS); } catch {}
  const apps = await Promise.all(packages().map(p => oneApp(p, token, gcs)));
  const fl = flags(), rl = released(), cc = countries(); for (const a of apps) { if (fl[a.id]) a.flag = fl[a.id]; if (cc[a.id]) a.country = cc[a.id];
    if (!a.tracks) continue;
    // релиз с наибольшим кодом версии (имя версии может не меняться, а код растёт)
    let top = null; for (const t of a.tracks) if (!['production', 'beta', 'internal'].includes(t.track)) for (const r of t.releases || []) { const c = Math.max(0, ...r.versionCodes.map(Number)); if (!top || c > top.c) top = { c, r }; }
    if (!top) continue;
    // в Analytics уже есть версия новее, чем в Play (релиз ещё не виден через API) — показываем её
    const cur = (String(top.r.name).match(/\d+(?:\.\d+)+/) || [''])[0];
    const hasProd = (a.tracks.find(t => t.track === 'production') || {}).releases?.length;
    if (!hasProd && a.newest && cur && cmpVer(a.newest.version, cur) > 0) { top.r.name = a.newest.version; top.r.date = a.newest.date; top.r.pending = true; }
    if (rl[a.id]) { a.releasedManual = rl[a.id]; if (!top.r.date || rl[a.id] > top.r.date) top.r.date = rl[a.id]; }
  }
  const v = { apps, installsAccess: apps.some(a => a.installs) ? true : instAccess, installsError: instError, updatedAt: new Date().toISOString() }; cache = { t: Date.now(), v }; return v;
}
module.exports = { getPlay, installsByCountry };

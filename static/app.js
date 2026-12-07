/* ── Watchlist Lelang: frontend v2 ─────────────────────────────────────────── */
'use strict';

// ── Constants ───────────────────────────────────────────────────────────────
const PAGE_SIZE = 48;
const DAY = 86400e3;

// Order matters: multi-word / more specific names first
const KNOWN_BRANDS = [
  'royal enfield', 'harley davidson', 'harley', 'mercedes-benz', 'mercedes', 'benz',
  'yamaha', 'honda', 'kawasaki', 'suzuki', 'bmw', 'triumph', 'ducati', 'ktm', 'vespa',
  'piaggio', 'benelli', 'bajaj', 'tvs', 'kymco', 'husqvarna', 'aprilia', 'moto guzzi', 'mv agusta',
  'toyota', 'daihatsu', 'mitsubishi', 'nissan', 'isuzu', 'hyundai', 'kia', 'mazda', 'ford',
  'chevrolet', 'audi', 'volkswagen', 'vw', 'wuling', 'proton', 'hino', 'scania', 'iveco',
  'lexus', 'subaru', 'dfsk', 'chery', 'byd', 'datsun', 'peugeot', 'volvo', 'mini', 'porsche', 'jeep',
  'apple', 'iphone', 'ipad', 'macbook', 'samsung', 'xiaomi', 'redmi', 'poco', 'oppo', 'vivo',
  'realme', 'infinix', 'google', 'asus', 'lenovo', 'acer', 'hp', 'dell', 'sony', 'canon', 'nikon',
];
const BRAND_ALIAS = {
  'iphone': 'apple', 'ipad': 'apple', 'macbook': 'apple', 'benz': 'mercedes', 'mercedes-benz': 'mercedes',
  'harley davidson': 'harley', 'vw': 'volkswagen', 'redmi': 'xiaomi', 'poco': 'xiaomi',
};
const BRAND_DISPLAY = {
  apple: 'Apple', bmw: 'BMW', ktm: 'KTM', tvs: 'TVS', dfsk: 'DFSK', byd: 'BYD', hp: 'HP',
  harley: 'Harley-Davidson', mercedes: 'Mercedes-Benz', 'royal enfield': 'Royal Enfield',
  'mv agusta': 'MV Agusta', 'moto guzzi': 'Moto Guzzi',
};
const BRAND_RES = KNOWN_BRANDS.map(b => [b, new RegExp(`(?<![a-z0-9])${b.replace(/[-]/g, '[- ]?')}(?![a-z0-9])`, 'i')]);

const CAT_ICONS = { motor: '🏍️', mobil: '🚗', elektronik: '📱', lifestyle: '👜', hve: '🚜', properti: '🏠', scrap: '♻️' };
const SITE_COLORS = { lelang: 'var(--blue)', ibid: 'var(--purple)', jba: 'var(--teal)' };
const MODEL_STOP = /^(di|tahun|thn|warna|type|tipe|merk|merek|kondisi|no|nomor|dengan|beserta|dan|tanpa|nopol|noka|nosin|imei|sn)$/i;

// ── State ───────────────────────────────────────────────────────────────────
const S = {
  items: [],
  keywords: [],
  kwLoaded: false,
  lastUpdated: null,
  scraping: false,
  error: null,
  loaded: false,

  cat: 'all',          // 'all' | 'incaran' | lowercase category
  site: 'all',
  q: '',
  sort: localStorage.getItem('wl.sort') || 'closing',
  brands: new Set(),
  models: new Set(),
  priceMin: 0,
  priceMax: 0,
  showClosed: false,
  onlyNew: false,
  closingSoon: false,

  view: localStorage.getItem('wl.view') || 'grid',
  feePct: parseFloat(localStorage.getItem('wl.feePct') ?? '5'),
  feeFixed: parseInt(localStorage.getItem('wl.feeFixed') ?? '0', 10),
  fbLoggedIn: null,
  page: 1,
  filtered: [],
};

const $ = id => document.getElementById(id);

// ── Text helpers ────────────────────────────────────────────────────────────
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function norm(s) {
  return String(s || '').toLowerCase().replace(/[\/_]/g, ' ').replace(/\s+/g, ' ');
}
function titleCaseWord(w) {
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}
// SHOUTING words (4+ letters, no digits) become Title Case; model codes like PCX/ADV/GL125 stay
function tameCaps(s) {
  return s.replace(/\b[A-Z][A-Z'.]{3,}\b/g, w => titleCaseWord(w));
}
function titleCaseAll(s) {
  return String(s || '').toLowerCase().replace(/(^|[\s(./-])([a-z])/g, (m, p, c) => p + c.toUpperCase());
}
function brandLabel(k) {
  return BRAND_DISPLAY[k] || titleCaseAll(k);
}
function catLabel(c) {
  return c.toLowerCase() === 'hve' ? 'Alat Berat' : titleCaseAll(c);
}
function catIcon(c) { return CAT_ICONS[(c || '').toLowerCase()] || '🏷️'; }
function siteKey(site) {
  if (site.includes('lelang')) return 'lelang';
  if (site.includes('ibid')) return 'ibid';
  if (site.includes('jba')) return 'jba';
  return 'lelang';
}
function siteShort(site) {
  return { lelang: 'Lelang.go.id', ibid: 'iBid', jba: 'JBA' }[siteKey(site)] || site;
}

// ── Numbers & dates ─────────────────────────────────────────────────────────
function parsePrice(str) {
  if (!str) return 0;
  return parseInt(String(str).replace(/[^\d]/g, '') || '0', 10);
}
function fmtRp(n) {
  return n ? 'Rp ' + n.toLocaleString('id-ID') : '';
}
function fmtRpShort(n) {
  if (n >= 1e9) return `Rp ${(n / 1e9).toLocaleString('id-ID', { maximumFractionDigits: 2 })} M`;
  if (n >= 1e6) return `Rp ${(n / 1e6).toLocaleString('id-ID', { maximumFractionDigits: 1 })} jt`;
  if (n >= 1e3) return `Rp ${Math.round(n / 1e3)} rb`;
  return fmtRp(n);
}
// "5jt", "1,5 juta", "500rb", "2m", "5.000.000" → rupiah
function parsePriceInput(s) {
  s = String(s || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return 0;
  const m = s.match(/^([\d.,]+)(jt|juta|rb|ribu|k|m|miliar|b)?$/);
  if (!m) return parseInt(s.replace(/\D/g, '') || '0', 10);
  const unit = m[2];
  if (!unit) return parseInt(m[1].replace(/\D/g, '') || '0', 10);
  const num = parseFloat(m[1].replace(/\./g, '').replace(',', '.'));
  const mult = { jt: 1e6, juta: 1e6, rb: 1e3, ribu: 1e3, k: 1e3, m: 1e9, miliar: 1e9, b: 1e9 }[unit];
  return Math.round(num * mult);
}
// lelang: ISO with offset; ibid: "YYYY-MM-DD HH:MM" in WIB
function parseDeadline(raw) {
  if (!raw) return 0;
  let s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) s = s.replace(' ', 'T') + ':00+07:00';
  const t = Date.parse(s);
  return isNaN(t) ? 0 : t;
}
function fmtDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short' }) + ', ' +
    d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }).replace('.', ':');
}
function fmtAge(sec) {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - sec));
  if (s < 60) return 'baru saja';
  if (s < 3600) return `${Math.floor(s / 60)} mnt lalu`;
  if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
  return `${Math.floor(s / 86400)} hari lalu`;
}
// Countdown pill for a deadline
function timeLeft(ts, sold = false, start = 0) {
  if (sold) return { cls: 'pill-closed', text: 'Terjual' };
  if (!ts) return null;
  if (start && start > Date.now()) {
    const ms0 = start - Date.now();
    if (ms0 < DAY) return { cls: 'pill-soon', text: `Buka ${new Date(start).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }).replace('.', ':')}` };
  }
  const ms = ts - Date.now();
  if (ms <= 0) return { cls: 'pill-closed', text: 'Sudah tutup' };
  const h = Math.floor(ms / 3600e3), m = Math.floor((ms % 3600e3) / 60e3);
  if (ms < 3600e3) return { cls: 'pill-urgent', text: `${m} mnt lagi` };
  if (ms < DAY) return { cls: 'pill-urgent', text: `${h} jam ${m} mnt lagi` };
  const d = Math.floor(ms / DAY);
  if (ms < 3 * DAY) return { cls: 'pill-soon', text: `${d} hari lagi` };
  return { cls: '', text: new Date(ts).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' }) };
}

// ── Title cleaning ──────────────────────────────────────────────────────────
function cleanTitle(item) {
  let t = String(item.title || '');
  const extra = [];

  if (siteKey(item.site) === 'ibid') {
    // "HONDA VARIO - 150 (2020 - AT) 2020" → "Honda Vario 150" + tags 2020, AT
    // also "SUZUKI APV GL 1.5 (2005 - MT) 2005" (no dash before the variant)
    const m = t.match(/^(.*?)\s*\((\d{4})\s*-\s*([A-Z]+)\)\s*(\d{4})?\s*$/);
    if (m) {
      t = m[1].replace(/\s+-\s+/g, ' ');
      extra.push(m[2], m[3] === 'AT' ? 'Matic' : m[3] === 'MT' ? 'Manual' : m[3]);
    }
    return { title: tameCaps(t).replace(/\s+/g, ' ').trim(), extra };
  }

  t = t.replace(/^\(?\s*LOT\s*\d+\s*\)?\s*[:.-]?\s*/i, '');
  t = t.replace(/^\d+\.\s*LOT\s*\d+\s*/i, '');
  // "BTD LOT 5: …", "Polres Bone Bolango : …" (office prefix before a colon)
  if (!t.slice(0, 70).includes('/')) t = t.replace(/^[A-Za-z0-9\s.,'()-]{3,60}:\s*/, '');
  // "1 (satu) unit", "(satu) paket", "2 unit", "1 bh"
  t = t.replace(/^\(?\s*\d*\s*(\([a-z\s]+\))?\s*(unit|paket|buah|bh|set)\s+/i, '');
  t = t.replace(/^(kendaraan\s+bermotor\s+roda\s+(dua|empat|2|4)|sepeda\s+motor|kendaraan\s+bermotor|kendaraan|barang|mobil|motor|handphone|hp)\b\s*[,:]?\s*/i, '');
  t = t.replace(/\b(merk|merek)\s*\/\s*(type|tipe)\s*:?\s*/gi, ' ');
  t = t.replace(/\b(merk|merek)\s*:?\s*/gi, '');
  t = t.replace(/[,;]?\s*\b(type|tipe)\s*:?\s*/gi, ' ');
  // Only the first item of a "paket"
  t = t.split(/;|\s+serta\s+|\s+beserta\s+/i)[0];
  // Location tail (shown separately)
  t = t.replace(/\s+di\s+(kota|kab|kabupaten|kec|kecamatan|jl|jalan|kantor|gudang|halaman|rupbasan|kpknl|polres|polda)\b.*$/i, '');
  t = t.replace(/\s+di\s+[A-Z].*$/, '');
  // Descriptive clauses that bloat the title
  t = t.replace(/[,;]?\s*\b(berwarna|warna|dengan\s+nomor|nomor\s+polisi|no\.?\s*pol(isi)?|nopol|no\.?\s*rangka|no\.?\s*mesin|noka|nosin|no\s+imei|imei|model\s+[A-Z0-9]{5,}|no\.?\s*ser(i|ial)?|sn)\b.*$/i, '');
  t = t.replace(/[,;]?\s*(?:no\s+|tanpa\s+)?\b(STNK|BPKB)\b(\s+(ada|lengkap|tidak(\s+ada)?|tdk))?/gi, '');
  t = t.replace(/[,;]?\s*kondisi\s*:?\s*(rusak\s+berat|rusak\s+ringan|rusak|baik\s+sekali|baik|normal|bekas|tidak\s+berfungsi)/gi, '');
  t = t.replace(/\s*\/\s*/g, ' ');
  // "Vespa VESPA GTS" → "Vespa GTS"
  t = t.replace(/\b(\w+)\s+\1\b/gi, '$1');
  t = t.replace(/\(\s*\)/g, '').replace(/^[\s,;:.-]+|[\s,;:.-]+$/g, '').replace(/\s+/g, ' ');
  t = tameCaps(t);
  if (t.length < 3) t = tameCaps(item.title);
  return { title: t.charAt(0).toUpperCase() + t.slice(1), extra };
}

function extractTags(raw) {
  const tags = [];
  for (const doc of ['STNK', 'BPKB']) {
    const m = raw.match(new RegExp(`(?:(no|tanpa|tidak\\s+ada)\\s+)?\\b${doc}\\b(?:\\s+(ada|lengkap|tidak(?:\\s+ada)?|tdk))?`, 'i'));
    if (!m) continue;
    const neg = !!m[1] || /tidak|tdk/i.test(m[2] || '');
    tags.push({ text: `${doc} ${neg ? '✗' : '✓'}`, cls: neg ? 'tag-bad' : 'tag-ok' });
  }
  const c = raw.match(/\bkondisi\s*:?\s*(rusak\s+berat|rusak\s+ringan|rusak|baik\s+sekali|baik|normal|bekas|tidak\s+berfungsi)/i)
         || raw.match(/\b(rusak\s+berat|rusak\s+ringan)\b/i);
  if (c) {
    const v = titleCaseAll(c[1]);
    tags.push({ text: v, cls: /rusak|tidak/i.test(v) ? 'tag-bad' : 'tag-ok' });
  }
  return tags;
}

// ── Brand / model ───────────────────────────────────────────────────────────
function detectBrand(text) {
  for (const [b, re] of BRAND_RES) {
    if (re.test(text)) return BRAND_ALIAS[b] || b;
  }
  return null;
}
function detectModel(cleanTitleText, brand) {
  if (!brand) return null;
  const names = KNOWN_BRANDS.filter(b => (BRAND_ALIAS[b] || b) === brand);
  const tl = cleanTitleText.toLowerCase();
  let idx = -1, len = 0;
  for (const n of names) {
    const i = tl.indexOf(n);
    if (i >= 0 && (idx < 0 || i < idx)) { idx = i; len = n.length; }
  }
  if (idx < 0) return null;
  const toks = cleanTitleText.slice(idx + len).trim().split(/\s+/).map(x => x.replace(/[;,.()]+$/g, ''));
  const out = [];
  for (const tok of toks) {
    if (!tok || MODEL_STOP.test(tok) || /^\d{4}$/.test(tok) || tok.length > 18) break;
    out.push(tok);
    if (out.length === 2) break;
    // a second token only if it looks like a variant (150, V2, RR, 1.5)
    const next = toks[out.length];
    if (!next || !/^(\d[\w.]*|[A-Za-z]{1,3}\d*|v\d+)$/i.test(next) || /^\d{4}$/.test(next)) break;
  }
  return out.length ? out.join(' ').toUpperCase() : null;
}

// ── Keyword matching (mirrors watchlist.py keyword_match) ───────────────────
let KW_RES = [];
function compileKeywords() {
  KW_RES = S.keywords.map(k => {
    const kw = k.toLowerCase();
    const e = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return [k, /\d$/.test(kw) ? new RegExp(`(?<![a-z0-9])${e}(?!\\d)`) : null];
  });
}
function matchKeyword(title) {
  const t = norm(title);
  for (const [k, re] of KW_RES) {
    if (re ? re.test(t) : t.includes(k.toLowerCase())) return k;
  }
  return '';
}

// ── Annotate ────────────────────────────────────────────────────────────────
function annotate(item) {
  const { title, extra } = cleanTitle(item);
  item._title = title;
  item._extra = extra;
  item._tags = extractTags(item.title || '');
  // _ts = last moment to join (lelang: deposit deadline), _end = bidding end
  item._end = parseDeadline(item.date);
  item._ts = parseDeadline(item.deposit_deadline) || item._end;
  item._deposit = parsePrice(item.deposit);
  item._start = parseDeadline(item.start_date);
  item._sold = !!item.sold;
  item._year = item.year || '';
  item._sellerOrg = titleCaseAll(item.seller_org || '').replace(/\bKpk\b/, 'KPK');
  item._warn = /tidak|karat|wajib|blokir|tanpa|hilang|rusak|banjir|sengketa|ditemukan/i.test(item.note || '');
  item._price = parsePrice(item.price);
  item._bid = parsePrice(item.highest_bid);
  item._brand = detectBrand(item.title || '');
  item._model = detectModel(title, item._brand);
  item._site = siteKey(item.site || '');
  item._cat = (item.category || '').toLowerCase();
  item._loc = titleCaseAll(item.location || '');
  item._search = norm(`${item.title} ${title} ${item.location} ${item.category} ${item.lot}`);
  item._new = item.first_seen && (Date.now() / 1000 - item.first_seen) < 86400;
}
function refreshDynamic() {
  const now = Date.now();
  for (const it of S.items) {
    it._closed = it._sold || (it._ts > 0 && it._ts <= now);
    it._kw = S.kwLoaded ? matchKeyword(it.title) : (it.keyword || '');
    const med = it.market && it.market.median;
    // FB median wildly off the auction limit = wrong comparables (DP prices, other model)
    it._mktSuspect = !!(med && it._price && (med < it._price * 0.4 || med > it._price * 4));
    it._mktThin = !!(med && it.market.n < 3);     // 1-2 listings: too few to trust
    it._profit = (med && it._price && !it._mktSuspect && !it._mktThin)
      ? Math.round(med - it._price * (1 + S.feePct / 100) - S.feeFixed) : null;
  }
}

// ── Data loading ────────────────────────────────────────────────────────────
async function loadItems() {
  const res = await fetch('/api/items');
  const data = await res.json();
  S.items = data.items || [];
  S.items.forEach(annotate);
  S.lastUpdated = data.last_updated;
  S.scraping = !!data.is_scraping;
  S.error = data.error;
  S.loaded = true;
  refreshDynamic();
}
async function loadKeywords() {
  try {
    S.keywords = await (await fetch('/api/watchlist')).json();
    S.kwLoaded = true;
    compileKeywords();
  } catch { /* keep server-side keyword tags */ }
}

// ── Filtering ───────────────────────────────────────────────────────────────
function baseFilter(list, { skipCat = false, skipSite = false, skipBrand = false } = {}) {
  const q = norm(S.q).trim();
  const now = Date.now();
  return list.filter(i => {
    if (!S.showClosed && i._closed) return false;
    if (!skipCat) {
      if (S.cat === 'incaran' && !i._kw) return false;
      if (S.cat !== 'all' && S.cat !== 'incaran' && i._cat !== S.cat) return false;
    }
    if (!skipSite && S.site !== 'all' && i._site !== S.site) return false;
    if (q && !q.split(' ').every(w => i._search.includes(w))) return false;
    if (S.priceMin && i._price < S.priceMin) return false;
    if (S.priceMax && (!i._price || i._price > S.priceMax)) return false;
    if (S.onlyNew && !i._new) return false;
    if (S.closingSoon && !(i._ts > now && i._ts - now < DAY)) return false;
    if (!skipBrand) {
      if (S.brands.size && !S.brands.has(i._brand)) return false;
      if (S.models.size && !S.models.has(`${i._brand}|${i._model}`)) return false;
    }
    return true;
  });
}

function sortList(list) {
  const now = Date.now();
  const closingKey = i => (!i._ts ? 3e15 : i._ts <= now ? 2e15 + (now - i._ts) : i._ts);
  const lateKey = i => (!i._ts ? -1 : i._ts <= now ? -2e15 + i._ts : i._ts);
  const by = {
    closing: (a, b) => closingKey(a) - closingKey(b),
    closing_late: (a, b) => lateKey(b) - lateKey(a),
    newest: (a, b) => (b.first_seen || 0) - (a.first_seen || 0),
    oldest: (a, b) => (a.first_seen || 0) - (b.first_seen || 0),
    price_asc: (a, b) => (a._price || Infinity) - (b._price || Infinity),
    price_desc: (a, b) => b._price - a._price,
    profit: (a, b) => (b._profit ?? -Infinity) - (a._profit ?? -Infinity),
  }[S.sort] || (() => 0);
  return list.sort((a, b) => (by(a, b) || closingKey(a) - closingKey(b)));
}

function applyFilters() {
  S.filtered = sortList(baseFilter(S.items));
}

// ── Rendering: card ─────────────────────────────────────────────────────────
function imgSrc(item) {
  const u = item.image_url;
  if (!u) return '';
  return u.startsWith('/') ? u : `/api/img?url=${encodeURIComponent(u)}`;
}

function cardHtml(item, idx = 0) {
  const tl = timeLeft(item._ts, item._sold, item._start);
  const src = imgSrc(item);
  const kw = item._kw;
  const hasDeposit = item.deposit_deadline && item._end && item._end !== item._ts;
  const deadlineLabel = hasDeposit ? 'Setor jaminan s/d' : item._site === 'lelang' ? 'Batas penawaran' : 'Lelang tutup';
  const isVehicle = item._cat === 'motor' || item._cat === 'mobil';
  const ownTitle = item.ownership ? `Bukti kepemilikan: ${item.ownership}` : '';
  const ownTags = [];
  for (const doc of ['STNK', 'BPKB']) {
    const v = item[`doc_${doc.toLowerCase()}`];
    if (v === 'ada') ownTags.push({ text: `${doc} ✓`, cls: 'tag-ok', title: ownTitle });
    else if (v === 'tidak') ownTags.push({ text: `${doc} ✗`, cls: 'tag-bad', title: ownTitle });
  }
  if (!ownTags.length && isVehicle && item._site === 'lelang' && (item._year || item.seller_org)) {
    ownTags.push({ text: 'Surat tidak disebut', cls: 'tag-bad', title: ownTitle || 'Bukti kepemilikan tidak dicantumkan' });
  }
  const tags = [
    ...ownTags,
    ...(item._year && !item._extra.includes(item._year) ? [{ text: item._year, cls: '' }] : []),
    ...(item.grade ? [{ text: `Grade ${item.grade}`, cls: '' }] : []),
    ...item._extra.map(t => ({ text: t, cls: '' })),
    ...item._tags.filter(t => !ownTags.some(o => o.text.split(' ')[0] === t.text.split(' ')[0])),
  ];
  const delay = Math.min(idx, 12) * 25;
  return `
  <article class="card${kw ? ' is-match' : ''}${item._closed ? ' is-closed' : ''}" style="animation-delay:${delay}ms" data-key="${esc(item.url || item.title)}">
    <div class="card-media">
      ${src ? `<img src="${esc(src)}" alt="" loading="lazy" decoding="async" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'media-fallback',textContent:'${catIcon(item.category)}'}))">`
            : `<div class="media-fallback">${catIcon(item.category)}</div>`}
      <div class="media-top">
        <span class="pill pill-site" style="pointer-events:none"><span class="site-dot" style="background:${SITE_COLORS[item._site]}"></span><span class="pill-site-name">${esc(siteShort(item.site))}</span></span>
        <button class="star-btn${kw ? ' on' : ''}" data-star="${esc(item.url || item.title)}" title="${kw ? `Cocok dengan keyword “${esc(kw)}”` : 'Pantau barang seperti ini'}" aria-label="Pantau">
          <svg><use href="#${kw ? 'i-star' : 'i-star-o'}"/></svg>
        </button>
      </div>
      <div class="media-bottom" style="pointer-events:none">
        ${tl ? `<span class="pill ${tl.cls}"><svg><use href="#i-clock"/></svg>${esc(tl.text)}</span>` : '<span></span>'}
        ${kw ? `<span class="pill pill-kw">★ ${esc(kw)}</span>` : item._new ? '<span class="pill pill-new">Baru</span>' : ''}
      </div>
    </div>
    <div class="card-body">
      <h3 class="card-title"><a class="card-link" href="${esc(item.url || '#')}" target="_blank" rel="noopener" title="${esc(item.title)}">${esc(item._title)}</a></h3>
      <div>
        <div class="card-price">${item._price ? `<small>${item._site === 'lelang' ? 'Limit' : 'Harga dasar'}</small>${esc(fmtRp(item._price))}` : '<small>Harga belum tersedia</small>'}</div>
        ${item._bid ? `<div class="card-bid">Penawaran tertinggi ${esc(fmtRp(item._bid))}</div>` : ''}
      </div>
      ${marketHtml(item)}
      <div class="card-meta">
        ${item._loc ? `<span><svg><use href="#i-pin"/></svg><em>${esc(item._loc)}</em></span>` : ''}
        ${item._ts ? `<span title="${deadlineLabel}"><svg><use href="#i-clock"/></svg><em>${deadlineLabel} ${esc(fmtDateTime(item._ts))}</em></span>` : ''}
        ${hasDeposit ? `<span title="Batas akhir penawaran"><svg><use href="#i-gavel"/></svg><em>Penawaran s/d ${esc(fmtDateTime(item._end))}</em></span>` : ''}
        ${item._start && item._start > Date.now() ? `<span><svg><use href="#i-gavel"/></svg><em>Buka ${esc(fmtDateTime(item._start))}</em></span>` : ''}
        ${item._deposit ? `<span><svg><use href="#i-sliders"/></svg><em>Jaminan ${esc(fmtRp(item._deposit))}</em></span>` : ''}
        ${item._sellerOrg ? `<span title="Penjual"><svg><use href="#i-list"/></svg><em>${esc(item._sellerOrg)}</em></span>` : ''}
      </div>
      ${item.note ? `<div class="card-note${item._warn ? ' warn' : ''}" title="${esc(item.note)}">${item._warn ? '⚠ ' : ''}${esc(item.note)}</div>` : ''}
      ${tags.length ? `<div class="card-tags">${tags.map(t => `<span class="tag ${t.cls}"${t.title ? ` title="${esc(t.title)}"` : ''}>${esc(t.text)}</span>`).join('')}</div>` : ''}
    </div>
  </article>`;
}

// ── FB Marketplace block ────────────────────────────────────────────────────
function marketHtml(item) {
  if (!item.market_query) return '';
  const m = item.market;
  if (item.market_pending) {
    return S.fbLoggedIn === false
      ? `<div class="mkt mkt-pending">Harga FB: menunggu akun FB dihubungkan</div>`
      : `<div class="mkt mkt-pending"><span class="mini-spin"></span>Mengecek harga di FB…</div>`;
  }
  if (!m) {
    return `<button class="mkt mkt-btn" data-mkt="${esc(item.url)}">Cek harga pasaran FB</button>`;
  }
  const age = m.ts ? fmtAge(m.ts) : '';
  if (!m.median) {
    return `<div class="mkt"><span class="mkt-muted">Belum ada pembanding di FB</span>
      <a class="mkt-link" href="${esc(m.search_url)}" target="_blank" rel="noopener">Lihat</a>
      <button class="mkt-re" data-mkt="${esc(item.url)}" title="Cek ulang (${esc(age)})">↻</button></div>`;
  }
  const p = item._profit;
  const pc = p == null ? '' : p >= 0 ? 'up' : 'down';
  const pct = (p != null && item._price) ? Math.round(p / (item._price * (1 + S.feePct / 100) + S.feeFixed) * 100) : null;
  return `<div class="mkt">
    <div class="mkt-row">
      <span class="mkt-label">Pasaran FB</span>
      <b>${esc(fmtRpShort(m.median))}</b>
      <span class="mkt-muted">${m.n} iklan${m.year_exact ? '' : ', tahun campur'}</span>
    </div>
    ${item._mktSuspect ? `<div class="mkt-muted" style="color:var(--orange)">Data FB meragukan (terlalu jauh dari limit), cek iklannya manual</div>` : ''}
    ${item._mktThin && !item._mktSuspect ? `<div class="mkt-muted" style="color:var(--orange)">Pembanding terlalu sedikit untuk hitung untung</div>` : ''}
    ${p != null ? `<div class="mkt-profit ${pc}" title="Median FB dikurangi limit + biaya ${S.feePct}%${S.feeFixed ? ' + ' + fmtRpShort(S.feeFixed) : ''}. Harga menang biasanya di atas limit.">
      ${p >= 0 ? 'Potensi untung' : 'Rugi'} ${esc(fmtRpShort(Math.abs(p)))}${pct != null ? ` (${p >= 0 ? '+' : '−'}${Math.abs(pct)}%)` : ''}</div>` : ''}
    <div class="mkt-row mkt-foot">
      <span class="mkt-muted">${esc(fmtRpShort(m.low))} sampai ${esc(fmtRpShort(m.high))} · ${esc(age)}</span>
      <a class="mkt-link" href="${esc(m.search_url)}" target="_blank" rel="noopener">Lihat iklan</a>
      <button class="mkt-re" data-mkt="${esc(item.url)}" title="Cek ulang">↻</button>
    </div>
  </div>`;
}

let _mktPoll = null;
async function checkMarket(url) {
  try {
    const r = await fetch('/api/market/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
    const d = await r.json();
    if (!r.ok) return toast(d.error || 'Gagal', true);
    if (!d.logged_in) toast('Facebook belum login di server, pengecekan menunggu login', true);
    else toast(d.position > 0 ? `Masuk antrean cek FB (#${d.position + 1})` : 'Mengecek harga di FB, sekitar 30 detik');
    const it = S.items.find(i => i.url === url);
    if (it) { it.market_pending = true; renderGrid(); renderSpotlight(); }
    startMarketPoll();
  } catch { toast('Gagal menghubungi server', true); }
}
function startMarketPoll() {
  if (_mktPoll) return;
  _mktPoll = setInterval(async () => {
    try {
      const st = await (await fetch('/api/market/status')).json();
      if (!st.queued && !st.current) {
        clearInterval(_mktPoll); _mktPoll = null;
        await loadItems(); renderAll({ keepPage: true });
        if (st.error) toast(`FB: ${st.error}`, true);
      }
    } catch {}
  }, 8000);
}

// ── Rendering: sections ─────────────────────────────────────────────────────
function renderStats() {
  const now = Date.now();
  const open = S.items.filter(i => !i._closed);
  const matches = open.filter(i => i._kw).length;
  const soon = open.filter(i => i._ts && i._ts - now < DAY).length;
  const fresh = open.filter(i => i._new).length;
  $('stats').innerHTML = `
    <button class="stat" data-stat="all"><div class="stat-val">${open.length.toLocaleString('id-ID')}</div><div class="stat-label">Lot masih buka</div></button>
    <button class="stat gold" data-stat="incaran"><div class="stat-val">${matches}</div><div class="stat-label">Cocok dengan incaran</div></button>
    <button class="stat red" data-stat="soon"><div class="stat-val">${soon}</div><div class="stat-label">Tutup dalam 24 jam</div></button>
    <button class="stat green" data-stat="new"><div class="stat-val">${fresh}</div><div class="stat-label">Baru masuk 24 jam</div></button>`;
  $('kw-count').textContent = S.keywords.length || '0';
}

function renderSpotlight() {
  const show = S.cat === 'all' && !S.q && !S.brands.size && !S.onlyNew && !S.closingSoon;
  const list = sortList(S.items.filter(i => i._kw && !i._closed)).slice(0, 16);
  $('spotlight').classList.toggle('hidden', !show || !list.length);
  if (!show || !list.length) return;
  $('spotlight-row').innerHTML = list.map(cardHtml).join('');
}

function renderCatChips() {
  const base = baseFilter(S.items, { skipCat: true, skipBrand: true });
  const counts = {};
  base.forEach(i => { if (i._cat) counts[i._cat] = (counts[i._cat] || 0) + 1; });
  const cats = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  const nKw = base.filter(i => i._kw).length;
  const chip = (key, label, n, extra = '') =>
    `<button class="chip${extra}${S.cat === key ? ' active' : ''}" data-cat="${key}" role="tab">${label}<span class="chip-count">${n.toLocaleString('id-ID')}</span></button>`;
  $('cat-chips').innerHTML =
    chip('all', 'Semua', base.length) +
    chip('incaran', '★ Incaran', nKw, ' chip-gold') +
    cats.map(c => chip(c, `${catIcon(c)} ${catLabel(c)}`, counts[c])).join('');
}

function renderSiteSeg() {
  const base = baseFilter(S.items, { skipSite: true, skipBrand: true });
  const counts = {};
  base.forEach(i => { counts[i._site] = (counts[i._site] || 0) + 1; });
  const sites = ['lelang', 'ibid', 'jba'].filter(s => counts[s] || S.site === s);
  $('site-seg').innerHTML =
    `<button data-site="all" class="${S.site === 'all' ? 'active' : ''}">Semua situs</button>` +
    sites.map(s => `<button data-site="${s}" class="${S.site === s ? 'active' : ''}"><span class="site-dot" style="background:${SITE_COLORS[s]}"></span>${{ lelang: 'Lelang.go.id', ibid: 'iBid', jba: 'JBA' }[s]} <span class="chip-count">${counts[s] || 0}</span></button>`).join('');
}

function renderBrandChips() {
  const base = baseFilter(S.items, { skipBrand: true });
  const counts = {};
  base.forEach(i => { if (i._brand) counts[i._brand] = (counts[i._brand] || 0) + 1; });
  // keep selected brands visible even if their count dropped to 0
  S.brands.forEach(b => { counts[b] = counts[b] || 0; });
  const brands = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  $('brand-chips').innerHTML = brands.length
    ? `<span class="chip-label">Merek</span>` + brands.map(b =>
        `<button class="chip${S.brands.has(b) ? ' active' : ''}" data-brand="${esc(b)}">${esc(brandLabel(b))}<span class="chip-count">${counts[b]}</span></button>`).join('')
    : '';

  // Models: only when exactly one brand is selected
  const mc = $('model-chips');
  if (S.brands.size !== 1) { mc.classList.add('hidden'); mc.innerHTML = ''; return; }
  const brand = [...S.brands][0];
  const mcounts = {};
  base.forEach(i => { if (i._brand === brand && i._model) mcounts[i._model] = (mcounts[i._model] || 0) + 1; });
  const models = Object.keys(mcounts).sort((a, b) => mcounts[b] - mcounts[a]).slice(0, 40);
  mc.classList.toggle('hidden', !models.length);
  mc.innerHTML = `<span class="chip-label">Model</span>` + models.map(m => {
    const k = `${brand}|${m}`;
    return `<button class="chip${S.models.has(k) ? ' active' : ''}" data-model="${esc(k)}">${esc(m)}<span class="chip-count">${mcounts[m]}</span></button>`;
  }).join('');
}

function activeFilterList() {
  const f = [];
  if (S.q) f.push({ k: 'q', label: `“${S.q}”` });
  if (S.cat !== 'all') f.push({ k: 'cat', label: S.cat === 'incaran' ? '★ Incaran' : catLabel(S.cat) });
  if (S.site !== 'all') f.push({ k: 'site', label: { lelang: 'Lelang.go.id', ibid: 'iBid', jba: 'JBA' }[S.site] });
  S.brands.forEach(b => f.push({ k: 'brand', v: b, label: brandLabel(b) }));
  S.models.forEach(m => f.push({ k: 'model', v: m, label: m.split('|')[1] }));
  if (S.priceMin || S.priceMax) f.push({ k: 'price', label: `${S.priceMin ? fmtRpShort(S.priceMin) : 'Rp 0'} sampai ${S.priceMax ? fmtRpShort(S.priceMax) : '∞'}` });
  if (S.onlyNew) f.push({ k: 'new', label: 'Baru 24 jam' });
  if (S.closingSoon) f.push({ k: 'soon', label: 'Tutup < 24 jam' });
  if (S.showClosed) f.push({ k: 'closed', label: 'Termasuk yang tutup' });
  return f;
}

function renderResultsHead() {
  const n = S.filtered.length;
  $('results-count').innerHTML = `<b>${n.toLocaleString('id-ID')}</b> lot`;
  const f = activeFilterList();
  $('active-filters').innerHTML = f.map(x =>
    `<span class="af-chip">${esc(x.label)}<button data-af="${x.k}" data-v="${esc(x.v || '')}" aria-label="Hapus filter"><svg><use href="#i-x"/></svg></button></span>`
  ).join('') + (f.length > 1 ? '<button class="af-clear" data-af="all">Reset semua</button>' : '');

  const extraCount = (S.priceMin || S.priceMax ? 1 : 0) + (S.showClosed ? 1 : 0) + (S.onlyNew ? 1 : 0);
  $('filter-badge').textContent = extraCount;
  $('filter-badge').classList.toggle('hidden', !extraCount);
}

function renderGrid() {
  const grid = $('grid');
  grid.className = `grid view-${S.view}`;
  if (!S.loaded) {
    grid.innerHTML = Array.from({ length: 8 }, () =>
      '<div class="skeleton"><div class="sk-media"></div><div class="sk-line" style="width:80%"></div><div class="sk-line" style="width:45%"></div></div>').join('');
    return;
  }
  if (!S.filtered.length) {
    const none = !S.items.length;
    grid.innerHTML = `<div class="empty">
      <div class="empty-emoji">${none ? '📭' : '🔍'}</div>
      <h3>${none ? 'Belum ada data' : 'Tidak ada lot yang cocok'}</h3>
      <div>${none ? 'Scan pertama sedang berjalan atau belum dimulai.' : S.cat === 'incaran' ? 'Belum ada lot yang cocok dengan keyword incaran kamu. Tambah keyword lain?' : 'Coba ubah atau hapus beberapa filter.'}</div>
      ${none ? '<button class="btn btn-gold" data-action="scan">Scan sekarang</button>'
        : S.cat === 'incaran' ? '<button class="btn btn-gold" data-action="keywords">Kelola keyword</button>'
        : '<button class="btn" data-af="all">Reset filter</button>'}
    </div>`;
    $('btn-load-more').classList.add('hidden');
    return;
  }
  const visible = S.filtered.slice(0, S.page * PAGE_SIZE);
  grid.innerHTML = visible.map((it, i) => cardHtml(it, i - (S.page - 1) * PAGE_SIZE)).join('');
  const rest = S.filtered.length - visible.length;
  const more = $('btn-load-more');
  more.classList.toggle('hidden', rest <= 0);
  more.textContent = `Tampilkan ${Math.min(rest, PAGE_SIZE)} lagi (${rest.toLocaleString('id-ID')} tersisa)`;
}

function renderStatus() {
  const el = $('status');
  el.className = 'status' + (S.scraping ? ' running' : S.error ? ' error' : '');
  $('status-text').textContent = S.scraping ? 'Sedang scan…'
    : S.lastUpdated ? `Diperbarui ${fmtAge(S.lastUpdated)}` : 'Belum pernah scan';
  el.title = S.error ? `Scan terakhir error: ${S.error}` : 'Scan otomatis tiap 30 menit';
  $('btn-refresh').classList.toggle('spinning', S.scraping);
  $('btn-refresh').disabled = S.scraping;
}

function renderAll({ keepPage = false } = {}) {
  if (!keepPage) S.page = 1;
  refreshDynamic();
  applyFilters();
  renderStats();
  renderSpotlight();
  renderCatChips();
  renderSiteSeg();
  renderBrandChips();
  renderResultsHead();
  renderGrid();
  renderStatus();
  syncUrl();
  if (drawerOpen()) renderKeywordList();
}

// Re-render after a filter change and bring the results into view
function update() {
  renderAll();
  const top = $('filters').getBoundingClientRect().top;
  if (top < headerH() - 1) {
    window.scrollTo({ top: window.scrollY + $('filters').getBoundingClientRect().top - headerH() + 1 });
  }
}

// ── URL state (so notification links / bookmarks open the right view) ─────
function syncUrl() {
  const p = new URLSearchParams();
  if (S.cat === 'incaran') p.set('filter', 'watchlist');
  else if (S.cat !== 'all') p.set('cat', S.cat);
  if (S.q) p.set('q', S.q);
  if (S.site !== 'all') p.set('site', S.site);
  const qs = p.toString();
  const url = location.pathname + (qs ? `?${qs}` : '');
  if (url !== location.pathname + location.search) history.replaceState(null, '', url);
}
function readUrl() {
  const p = new URLSearchParams(location.search);
  if (p.get('filter') === 'watchlist') S.cat = 'incaran';
  else if (p.get('cat')) S.cat = p.get('cat').toLowerCase();
  if (p.get('q')) { S.q = p.get('q'); $('search-input').value = S.q; }
  if (p.get('site')) S.site = p.get('site');
}

// ── Keyword drawer ──────────────────────────────────────────────────────────
function drawerOpen() { return $('drawer').classList.contains('open'); }
function openDrawer(prefill = '') {
  $('drawer').classList.add('open');
  $('drawer').setAttribute('aria-hidden', 'false');
  $('drawer-overlay').classList.remove('hidden');
  renderKeywordList();
  const inp = $('kw-input');
  inp.value = prefill;
  setTimeout(() => { inp.focus(); inp.select(); }, 200);
}
function closeDrawer() {
  $('drawer').classList.remove('open');
  $('drawer').setAttribute('aria-hidden', 'true');
  $('drawer-overlay').classList.add('hidden');
}
function renderKeywordList() {
  const hits = {};
  S.items.forEach(i => { if (i._kw && !i._closed) hits[i._kw] = (hits[i._kw] || 0) + 1; });
  const kws = [...S.keywords].sort((a, b) => (hits[b] || 0) - (hits[a] || 0) || a.localeCompare(b));
  $('kw-list').innerHTML = kws.length ? kws.map(k => `
    <div class="kw-item${hits[k] ? ' has-hits' : ''}">
      <span class="kw-name">${esc(k)}</span>
      ${hits[k] ? `<button class="kw-hits kw-hits-btn" data-kw-show="${esc(k)}">${hits[k]} lot buka</button>` : '<span class="kw-hits">belum ada</span>'}
      <button class="kw-del" data-kw-del="${esc(k)}" title="Hapus keyword" aria-label="Hapus ${esc(k)}"><svg><use href="#i-x"/></svg></button>
    </div>`).join('')
    : '<div class="empty" style="padding:30px 10px">Belum ada keyword. Tambahkan merek atau model yang kamu incar.</div>';
}
let _scanAfterKw = null;
async function addKeyword(raw) {
  const kw = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!kw) return;
  if (S.keywords.includes(kw)) { toast(`“${kw}” sudah ada di incaran`); return; }
  const res = await fetch('/api/watchlist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keyword: kw }) });
  if (!res.ok) { toast('Gagal menyimpan keyword', true); return; }
  S.keywords = await res.json();
  compileKeywords();
  $('kw-input').value = '';
  const n = S.items.filter(i => !i._closed && matchKeyword(i.title) === kw).length;
  renderAll({ keepPage: true });
  toast(n ? `★ “${kw}” ditambahkan: ${n} lot cocok, dikirim ke HP sebentar lagi` : `★ “${kw}” ditambahkan. Kamu akan dapat notifikasi kalau ada lot baru`);
  // Let the server re-tag + notify soon (debounced so several adds = one scan)
  clearTimeout(_scanAfterKw);
  _scanAfterKw = setTimeout(() => triggerScan(true), 15000);
}
async function removeKeyword(kw) {
  const res = await fetch('/api/watchlist', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keyword: kw }) });
  if (!res.ok) { toast('Gagal menghapus keyword', true); return; }
  S.keywords = await res.json();
  compileKeywords();
  renderAll({ keepPage: true });
  toast(`“${kw}” dihapus dari incaran`);
}
function suggestKeyword(item) {
  if (item._brand && item._model) return `${brandLabel(item._brand)} ${item._model}`.toLowerCase();
  if (item._brand) return brandLabel(item._brand).toLowerCase();
  return item._title.split(/\s+/).slice(0, 2).join(' ').toLowerCase();
}

// ── Scan / polling ──────────────────────────────────────────────────────────
let _poll = null;
async function triggerScan(silent = false) {
  try {
    const r = await (await fetch('/api/refresh', { method: 'POST' })).json();
    if (r.status === 'started' && !silent) toast('Scan dimulai, biasanya 3 sampai 5 menit');
    S.scraping = true;
    renderStatus();
    startFastPoll();
  } catch { if (!silent) toast('Tidak bisa memulai scan', true); }
}
function startFastPoll() {
  if (_poll) return;
  _poll = setInterval(checkStatus, 4000);
}
let _knownUpdated = null;
async function checkStatus() {
  try {
    const s = await (await fetch('/api/status')).json();
    const wasScraping = S.scraping;
    S.scraping = !!s.is_scraping;
    S.error = s.error;
    if (s.last_updated !== _knownUpdated && !s.is_scraping) {
      _knownUpdated = s.last_updated;
      const before = new Set(S.items.map(i => i.url));
      await loadItems();
      const added = S.items.filter(i => !before.has(i.url));
      renderAll({ keepPage: true });
      if (wasScraping || added.length) {
        const m = added.filter(i => i._kw).length;
        toast(added.length ? `${added.length} lot baru${m ? `, ${m} cocok dengan incaran ★` : ''}` : 'Scan selesai, tidak ada lot baru');
      }
    } else {
      renderStatus();
    }
    if (!S.scraping && _poll) { clearInterval(_poll); _poll = null; }
  } catch { /* offline: try again next tick */ }
}

// ── Browser push (optional, ntfy is the main channel) ───────────────────────
let _swReg = null;
function b64ToBytes(b64) {
  const pad = '='.repeat((4 - b64.length % 4) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}
async function initBrowserPush() {
  const btn = $('btn-browser-push');
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  try { _swReg = await navigator.serviceWorker.register('/sw.js'); } catch { return; }
  const sync = async () => {
    const sub = await _swReg.pushManager.getSubscription();
    btn.classList.toggle('hidden', Notification.permission === 'denied');
    btn.textContent = sub ? 'Matikan notifikasi browser ini' : 'Aktifkan juga notifikasi di browser ini';
  };
  await sync();
  btn.addEventListener('click', async () => {
    const sub = await _swReg.pushManager.getSubscription();
    if (sub) {
      await sub.unsubscribe();
      await fetch('/api/unsubscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub.toJSON()) });
      toast('Notifikasi browser dimatikan');
      return sync();
    }
    if (await Notification.requestPermission() !== 'granted') return sync();
    try {
      const { key } = await (await fetch('/api/vapid-public-key')).json();
      const ns = await _swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
      await fetch('/api/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ns.toJSON()) });
      toast('Notifikasi browser aktif');
    } catch { toast('Tidak bisa mengaktifkan notifikasi browser', true); }
    sync();
  });
}

// ── Toast ───────────────────────────────────────────────────────────────────
let _toastT = null;
function toast(msg, isError = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast' + (isError ? ' error' : '');
  clearTimeout(_toastT);
  _toastT = setTimeout(() => el.classList.add('hidden'), 4500);
}

// ── Layout helpers ──────────────────────────────────────────────────────────
function headerH() { return document.querySelector('.topbar').offsetHeight; }
function syncHeaderH() {
  document.documentElement.style.setProperty('--header-h', headerH() + 'px');
}

// ── Events ──────────────────────────────────────────────────────────────────
function findItem(key) {
  return S.items.find(i => (i.url || i.title) === key);
}

function bindEvents() {
  // Search (debounced)
  let st = null;
  $('search-input').addEventListener('input', e => {
    $('search-clear').classList.toggle('hidden', !e.target.value);
    clearTimeout(st);
    st = setTimeout(() => { S.q = e.target.value.trim(); update(); }, 180);
  });
  $('search-clear').addEventListener('click', () => {
    $('search-input').value = ''; $('search-clear').classList.add('hidden');
    S.q = ''; update(); $('search-input').focus();
  });
  document.addEventListener('keydown', e => {
    if (e.key === '/' && document.activeElement.tagName !== 'INPUT') { e.preventDefault(); $('search-input').focus(); }
    if (e.key === 'Escape' && drawerOpen()) closeDrawer();
  });

  $('btn-refresh').addEventListener('click', () => triggerScan());
  $('btn-keywords').addEventListener('click', () => openDrawer());
  $('drawer-close').addEventListener('click', closeDrawer);
  $('drawer-overlay').addEventListener('click', closeDrawer);
  $('kw-form').addEventListener('submit', e => { e.preventDefault(); addKeyword($('kw-input').value); });
  $('kw-list').addEventListener('click', e => {
    const del = e.target.closest('[data-kw-del]');
    if (del) return removeKeyword(del.dataset.kwDel);
    const show = e.target.closest('[data-kw-show]');
    if (show) {
      closeDrawer();
      S.cat = 'incaran'; S.q = show.dataset.kwShow; $('search-input').value = S.q;
      $('search-clear').classList.remove('hidden');
      update();
    }
  });

  $('sort-select').value = S.sort;
  $('sort-select').addEventListener('change', e => {
    S.sort = e.target.value; localStorage.setItem('wl.sort', S.sort); update();
  });

  $('btn-more-filters').addEventListener('click', () => $('more-filters').classList.toggle('hidden'));
  let pt = null;
  const onPrice = () => {
    clearTimeout(pt);
    pt = setTimeout(() => { S.priceMin = parsePriceInput($('price-min').value); S.priceMax = parsePriceInput($('price-max').value); update(); }, 350);
  };
  $('price-min').addEventListener('input', onPrice);
  $('price-max').addEventListener('input', onPrice);
  $('show-closed').addEventListener('change', e => { S.showClosed = e.target.checked; update(); });
  $('only-new').addEventListener('change', e => { S.onlyNew = e.target.checked; update(); });

  $('view-seg').addEventListener('click', e => {
    const b = e.target.closest('[data-view]'); if (!b) return;
    S.view = b.dataset.view; localStorage.setItem('wl.view', S.view);
    $('view-seg').querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b));
    renderGrid();
  });

  $('cat-chips').addEventListener('click', e => {
    const b = e.target.closest('[data-cat]'); if (!b) return;
    S.cat = b.dataset.cat; S.brands.clear(); S.models.clear(); update();
  });
  $('site-seg').addEventListener('click', e => {
    const b = e.target.closest('[data-site]'); if (!b) return;
    S.site = b.dataset.site; update();
  });
  $('brand-chips').addEventListener('click', e => {
    const b = e.target.closest('[data-brand]'); if (!b) return;
    const k = b.dataset.brand;
    if (S.brands.has(k)) S.brands.delete(k); else S.brands.add(k);
    for (const m of [...S.models]) if (!S.brands.has(m.split('|')[0])) S.models.delete(m);
    update();
  });
  $('model-chips').addEventListener('click', e => {
    const b = e.target.closest('[data-model]'); if (!b) return;
    const k = b.dataset.model;
    if (S.models.has(k)) S.models.delete(k); else S.models.add(k);
    update();
  });

  $('stats').addEventListener('click', e => {
    const b = e.target.closest('[data-stat]'); if (!b) return;
    const k = b.dataset.stat;
    resetFilters(false);
    if (k === 'incaran') S.cat = 'incaran';
    if (k === 'soon') { S.closingSoon = true; S.sort = 'closing'; $('sort-select').value = 'closing'; }
    if (k === 'new') { S.onlyNew = true; $('only-new').checked = true; }
    renderAll();
    $('filters').scrollIntoView({ behavior: 'smooth' });
  });
  $('btn-spot-all').addEventListener('click', () => {
    S.cat = 'incaran'; renderAll(); $('filters').scrollIntoView({ behavior: 'smooth' });
  });

  // Active filter chips, empty-state buttons
  document.addEventListener('click', e => {
    const af = e.target.closest('[data-af]');
    if (af) {
      const k = af.dataset.af, v = af.dataset.v;
      if (k === 'all') resetFilters(false);
      if (k === 'q') { S.q = ''; $('search-input').value = ''; $('search-clear').classList.add('hidden'); }
      if (k === 'cat') S.cat = 'all';
      if (k === 'site') S.site = 'all';
      if (k === 'brand') { S.brands.delete(v); for (const m of [...S.models]) if (m.startsWith(v + '|')) S.models.delete(m); }
      if (k === 'model') S.models.delete(v);
      if (k === 'price') { S.priceMin = S.priceMax = 0; $('price-min').value = $('price-max').value = ''; }
      if (k === 'new') { S.onlyNew = false; $('only-new').checked = false; }
      if (k === 'soon') S.closingSoon = false;
      if (k === 'closed') { S.showClosed = false; $('show-closed').checked = false; }
      return update();
    }
    const act = e.target.closest('[data-action]');
    if (act?.dataset.action === 'scan') return triggerScan();
    if (act?.dataset.action === 'keywords') return openDrawer();

    const mk = e.target.closest('[data-mkt]');
    if (mk) { e.preventDefault(); e.stopPropagation(); return checkMarket(mk.dataset.mkt); }

    const star = e.target.closest('[data-star]');
    if (star) {
      e.preventDefault(); e.stopPropagation();
      const item = findItem(star.dataset.star);
      if (!item) return;
      if (item._kw) { toast(`Sudah dipantau lewat keyword “${item._kw}”`); openDrawer(); }
      else openDrawer(suggestKeyword(item));
    }
  });

  $('fee-pct').value = S.feePct;
  $('fee-fixed').value = S.feeFixed ? (S.feeFixed / 1e6).toLocaleString('id-ID') + 'jt' : '';
  const onFee = () => {
    S.feePct = parseFloat(String($('fee-pct').value).replace(',', '.')) || 0;
    S.feeFixed = parsePriceInput($('fee-fixed').value);
    localStorage.setItem('wl.feePct', S.feePct);
    localStorage.setItem('wl.feeFixed', S.feeFixed);
    renderAll({ keepPage: true });
  };
  $('fee-pct').addEventListener('change', onFee);
  $('fee-fixed').addEventListener('change', onFee);

  $('btn-load-more').addEventListener('click', () => { S.page++; renderGrid(); });
  // Infinite scroll
  new IntersectionObserver(entries => {
    if (entries[0].isIntersecting && !$('btn-load-more').classList.contains('hidden')) { S.page++; renderGrid(); }
  }, { rootMargin: '600px' }).observe($('btn-load-more'));

  // Sticky filter bar shadow
  const onScroll = () => {
    const f = $('filters');
    f.classList.toggle('stuck', f.getBoundingClientRect().top <= headerH() + 0.5);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', syncHeaderH);
}

function resetFilters(render = true) {
  S.cat = 'all'; S.site = 'all'; S.q = ''; S.brands.clear(); S.models.clear();
  S.priceMin = S.priceMax = 0; S.onlyNew = false; S.closingSoon = false; S.showClosed = false;
  $('search-input').value = ''; $('search-clear').classList.add('hidden');
  $('price-min').value = $('price-max').value = '';
  $('only-new').checked = false; $('show-closed').checked = false;
  if (render) update();
}

// ── Init ────────────────────────────────────────────────────────────────────
async function init() {
  syncHeaderH();
  readUrl();
  $('view-seg').querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.view === S.view));
  bindEvents();
  renderGrid();   // skeleton

  try {
    await Promise.all([loadKeywords(), loadItems()]);
    _knownUpdated = S.lastUpdated;
  } catch {
    toast('Gagal memuat data dari server', true);
  }
  renderAll();
  if (S.scraping) startFastPoll();
  if (S.items.some(i => i.market_pending)) startMarketPoll();
  fetch('/api/market/status').then(r => r.json()).then(st => {
    S.fbLoggedIn = st.logged_in;
    if (!st.logged_in) { renderGrid(); renderSpotlight(); }
    $('fb-status').textContent = st.logged_in
      ? `Terhubung (pencarian di area ${st.city}). Lot incaran dicek otomatis, lot lain lewat tombol "Cek harga pasaran FB".`
      : 'Belum login. Pengecekan harga akan menunggu sampai akun FB dihubungkan di PC server.';
  }).catch(() => {});

  // Background: pick up finished scans, keep countdowns + "x mnt lalu" fresh
  setInterval(checkStatus, 60000);
  setInterval(() => { renderStatus(); }, 30000);
  setInterval(() => { if (!drawerOpen()) renderAll({ keepPage: true }); }, 5 * 60000);

  initBrowserPush();
}

document.addEventListener('DOMContentLoaded', init);

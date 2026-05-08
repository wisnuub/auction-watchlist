/* ── Auction Watchlist — frontend app ─────────────────────────────────────── */

// ── Known brands (case-insensitive detection from item titles) ────────────
const KNOWN_BRANDS = [
  // Motorcycles
  'yamaha','honda','kawasaki','suzuki','bmw','triumph','ducati','ktm',
  'harley','royal enfield','bajaj','tvs','hero',
  // Cars
  'toyota','daihatsu','mitsubishi','nissan','isuzu','hyundai','kia',
  'mazda','ford','chevrolet','mercedes','benz','audi','volkswagen',
  'wuling','proton','hino','scania','iveco',
  // Electronics
  'apple','iphone','samsung','xiaomi','oppo','vivo','realme','google',
];

// Canonical display name for a brand key
const BRAND_DISPLAY = {
  'iphone': 'Apple / iPhone',
  'apple':  'Apple / iPhone',
  'bmw':    'BMW',
  'ktm':    'KTM',
  'tvs':    'TVS',
};

function canonicalBrand(raw) {
  const k = raw.toLowerCase();
  if (k === 'iphone' || k === 'apple') return 'apple';
  return k;
}

// ── App state ─────────────────────────────────────────────────────────────
const S = {
  items: [],
  filtered: [],
  newKeys: new Set(),

  activeCategory: 'all',
  activeSite: 'all',
  searchQuery: '',
  sortBy: 'newest',

  // brand key → true (checked) / false (unchecked). Missing = checked.
  brandFilter: {},
  // "brand|model" key → true/false
  modelFilter: {},

  page: 1,
  pageSize: 50,
  viewMode: 'list',   // 'grid' | 'list' | 'compact'

  autoRefreshMin: 0,
  nextRefreshAt: null,
  isScraping: false,
  pollTimer: null,
  countdownTimer: null,
};

// ── Utility ───────────────────────────────────────────────────────────────
function itemKey(item) {
  return `${item.site}|${item.title.slice(0, 60)}`;
}
function parsePrice(str) {
  if (!str) return 0;
  return parseInt(str.replace(/[^\d]/g, '') || '0', 10);
}
function _parseDate(raw) {
  if (!raw) return 0;
  try { const d = new Date(raw.replace(' ', 'T')); return isNaN(d) ? 0 : d.getTime(); }
  catch { return 0; }
}
function fmtDate(raw) {
  if (!raw) return '';
  try {
    const d = new Date(raw.replace(' ', 'T'));
    if (isNaN(d)) return raw;
    return d.toLocaleDateString('id-ID', { day:'2-digit', month:'short', year:'numeric' })
      + ' ' + d.toLocaleTimeString('id-ID', { hour:'2-digit', minute:'2-digit' });
  } catch { return raw; }
}
function fmtAge(ts) {
  const sec = Math.floor(Date.now()/1000 - ts);
  if (sec < 60)    return `${sec}s ago`;
  if (sec < 3600)  return `${Math.floor(sec/60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec/3600)}h ago`;
  return `${Math.floor(sec/86400)}d ago`;
}
function fmtCountdown(sec) {
  const m = Math.floor(sec/60), s = sec%60;
  return `${m}:${String(s).padStart(2,'0')}`;
}
function escHtml(s) {
  return String(s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function siteCls(site) {
  if (site.includes('lelang')) return 'site-lelang';
  if (site.includes('ibid'))   return 'site-ibid';
  if (site.includes('jba'))    return 'site-jba';
  return 'site-lelang';
}
function siteLabel(site) {
  if (site.includes('lelang')) return 'lelang.go.id';
  if (site.includes('ibid'))   return 'ibid.astra.co.id';
  if (site.includes('jba'))    return 'jba.co.id';
  return site.split('/')[0];
}
const CAT_ICONS = { motor:'🏍️', mobil:'🚗', elektronik:'📱', lifestyle:'👜', hve:'🚜', properti:'🏠', scrap:'♻️' };
function catIcon(cat) { return CAT_ICONS[(cat||'').toLowerCase()] || '🏷️'; }

// ── Title cleaning ────────────────────────────────────────────────────────
function cleanTitle(item) {
  let t = item.title;
  if (item.site === 'lelang.go.id') {
    // "(LOT 3) " prefix
    t = t.replace(/^\(LOT\s*\d+\)\s*/i, '');
    // "29. LOT 29 " or "LOT 29 " prefix
    t = t.replace(/^\d+\.\s*LOT\s*\d+\s*/i, '');
    t = t.replace(/^LOT\s*\d+\s*/i, '');
    // "Polres Bone Bolango : " — org/office name before colon (no slash = not a model)
    if (!t.includes('/')) t = t.replace(/^[A-Za-z0-9\s.,'()-]{4,60}:\s*/, '');
    // "1 unit " / "2 (dua) unit " quantity prefix
    t = t.replace(/^\d+\s*(?:\([^)]+\)\s*)?[Uu]nit\s+/i, '');
    // Generic category prefix
    t = t.replace(/^(?:Sepeda\s+Motor|Kendaraan\s+Bermotor|Kendaraan|Barang)\s+/i, '');
    // Trailing " di Kab./Kota … " location (already in card details)
    t = t.replace(/\s+di\s+.+$/i, '');
    // Normalize slash: "Honda / GL125" → "Honda GL125"
    t = t.replace(/\s*\/\s*/g, ' ');
    // Strip STNK/BPKB clauses → badges
    t = t.replace(/[,;]?\s*(?:no\s+)?(?:STNK|BPKB)(?:\s+(?:ada|lengkap|tidak(?:\s+ada)?|tdk|no|tanpa))?/gi, '');
    // Strip condition clauses → badges
    t = t.replace(/[,;]?\s*kondisi\s*:?\s*(?:rusak\s+berat|rusak\s+ringan|rusak|baik\s+sekali|baik|normal|bekas|tidak\s+berfungsi)/gi, '');
    t = t.replace(/[,;]?\s*\brusak\s+(?:berat|ringan)\b/gi, '');
    // Clean stray punctuation left at start/end
    t = t.replace(/^[\s,;:]+|[\s,;:]+$/g, '');
  }
  return t.trim() || item.title;
}

// ── Condition extraction ("Kondisi Rusak Berat" → badge) ─────────────────
function extractCondition(rawTitle) {
  // Match "Kondisi <value>" or standalone condition words
  const re = /\bkondisi\s*:?\s*(rusak\s+berat|rusak\s+ringan|rusak|baik\s+sekali|baik|normal|bekas|tidak\s+berfungsi)/i;
  const standalone = /\b(rusak\s+berat|rusak\s+ringan)\b/i;
  let m = rawTitle.match(re) || rawTitle.match(standalone);
  if (!m) return null;
  // Title-case the value
  const val = (m[1] || m[0]).trim().replace(/\b\w/g, c => c.toUpperCase());
  return val;
}

// ── Document tag extraction (STNK / BPKB) ────────────────────────────────
function extractDocTags(rawTitle) {
  const tags = [];
  for (const doc of ['STNK', 'BPKB']) {
    const re = new RegExp(
      `(?:(no|tanpa)\\s+)?\\b${doc}\\b(?:\\s+(ada|lengkap|tidak(?:\\s+ada)?|tdk))?`, 'i'
    );
    const m = rawTitle.match(re);
    if (!m) continue;
    const prefix = m[1] || '';  // "no" / "tanpa" before the word
    const suffix = m[2] || '';  // "ada" / "tidak" after the word
    const negative = /no|tanpa/i.test(prefix) || /tidak|tdk/i.test(suffix);
    tags.push({ doc, has: !negative });
  }
  return tags;
}

// ── Brand / model extraction ──────────────────────────────────────────────
function detectBrand(title) {
  const t = title.toLowerCase();
  for (const b of KNOWN_BRANDS) {
    if (t.includes(b)) return canonicalBrand(b);
  }
  return null;
}

function detectModel(title, brandKey) {
  if (!brandKey) return null;
  const t = title;
  const tl = t.toLowerCase();
  // Find the brand in the string
  let brandStr = null;
  for (const b of KNOWN_BRANDS) {
    if (canonicalBrand(b) === brandKey && tl.includes(b)) {
      brandStr = b;
      break;
    }
  }
  if (!brandStr) return null;
  const idx = tl.indexOf(brandStr);
  const after = t.slice(idx + brandStr.length).trim();
  // Take up to 3 tokens, stopping at year / "di " / "tahun" / "warna" / serial numbers
  const tokens = after.split(/\s+/);
  const modelTokens = [];
  for (const tok of tokens.slice(0, 4)) {
    if (/^\d{4}$/.test(tok)) break;           // year
    if (/^(di|tahun|warna|type|tipe|merk|kondisi)$/i.test(tok)) break;
    if (tok.length > 20) break;               // likely a serial
    modelTokens.push(tok.replace(/[;,]$/, ''));
  }
  const model = modelTokens.join(' ').trim();
  return model || null;
}

// Annotate each item with brand + model keys (done once on fetch)
function annotateItems(items) {
  for (const item of items) {
    if (!item._brand) {
      item._brand = detectBrand(item.title);
    }
    if (!item._model && item._brand) {
      const raw = detectModel(item.title, item._brand);
      item._model = raw ? raw.toUpperCase() : null;
    }
  }
}

// ── Watchlist keyword modal ───────────────────────────────────────────────────
let _cachedKeywords = [];

async function _fetchAndCacheKeywords() {
  try {
    const res = await fetch('/api/watchlist');
    _cachedKeywords = await res.json();
  } catch {}
}

function initWatchlistUI() {
  const overlay  = document.getElementById('wl-modal-overlay');
  const textarea = document.getElementById('wl-textarea');
  const btnEdit  = document.getElementById('btn-edit-watchlist');
  const btnSave  = document.getElementById('wl-btn-save');
  const btnClose = document.getElementById('wl-modal-close');
  const btnCancel= document.getElementById('wl-btn-cancel');

  // Pre-load on startup
  _fetchAndCacheKeywords();

  function openModal() {
    textarea.value = _cachedKeywords.join('\n');
    overlay.classList.remove('hidden');
    textarea.focus();
  }

  function closeModal() {
    overlay.classList.add('hidden');
  }

  async function saveModal() {
    const keywords = textarea.value
      .split('\n')
      .map(k => k.trim().toLowerCase())
      .filter(Boolean);
    await fetch('/api/watchlist/bulk', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keywords }),
    });
    _cachedKeywords = keywords;
    closeModal();
    showToast(`✅ Watchlist saved (${keywords.length} keywords)`);
  }

  btnEdit.addEventListener('click', openModal);
  btnSave.addEventListener('click', saveModal);
  btnClose.addEventListener('click', closeModal);
  btnCancel.addEventListener('click', closeModal);
  overlay.addEventListener('click', e => { if (e.target === overlay) closeModal(); });
  textarea.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) saveModal();
  });
}

// ── Fetch ─────────────────────────────────────────────────────────────────
async function fetchItems() {
  try {
    const res = await fetch('/api/items');
    const data = await res.json();

    S.isScraping = data.is_scraping;
    S.items = data.items || [];
    S.newKeys = new Set((data.items||[]).filter(i=>i.is_new).map(itemKey));

    annotateItems(S.items);
    rebuildCategoryChips();
    rebuildSiteOptions();
    rebuildSidebar();
    applyFilters();
    renderCards();
    updateStatusBar(data);

    if (S.newKeys.size > 0) {
      showToast(`✅ ${S.newKeys.size} new item${S.newKeys.size>1?'s':''} found!`);
    }
  } catch (err) {
    console.error('fetchItems:', err);
  }
}

async function triggerRefresh() {
  try {
    const res = await fetch('/api/refresh', { method:'POST' });
    const data = await res.json();
    if (data.status === 'started' || data.status === 'already_running') {
      startPolling();
    }
  } catch {
    showToast('⚠️ Could not start refresh', true);
  }
}

// ── Polling while scraper runs ────────────────────────────────────────────
function startPolling() {
  if (S.pollTimer) return;
  setScrapingUI(true);
  S.pollTimer = setInterval(async () => {
    try {
      const res = await fetch('/api/status');
      const s = await res.json();
      S.isScraping = s.is_scraping;
      updateStatusBadge(s.is_scraping, s.error);
      if (!s.is_scraping) {
        clearInterval(S.pollTimer); S.pollTimer = null;
        setScrapingUI(false);
        await fetchItems();
        if (s.error) showToast(`⚠️ ${s.error.slice(0,80)}`, true);
      }
    } catch { /* keep polling */ }
  }, 3000);
}

// ── UI helpers ────────────────────────────────────────────────────────────
function setScrapingUI(running) {
  const btn = document.getElementById('btn-refresh');
  btn.disabled = running;
  btn.textContent = running ? '⟳ Scanning…' : '⟳ Refresh';
  updateStatusBadge(running, null);
}
function updateStatusBadge(running, error) {
  const b = document.getElementById('status-badge');
  b.className = 'status-badge ' + (error?'error': running?'running':'idle');
  b.textContent = error ? '● Error' : running ? '● Scanning…' : '● Idle';
}
function updateStatusBar(data) {
  document.getElementById('last-updated').textContent =
    data.last_updated ? `Updated ${fmtAge(data.last_updated)}` : '—';
  updateStatusBadge(data.is_scraping, data.error);
  const el = document.getElementById('new-count');
  if (S.newKeys.size > 0) {
    el.textContent = `🟢 ${S.newKeys.size} new`;
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

// ── Category chips ────────────────────────────────────────────────────────
function rebuildCategoryChips() {
  const cats = [...new Set(S.items.map(i=>i.category).filter(Boolean))].sort();
  const wrap = document.getElementById('category-chips');
  // Preserve the two static chips (All + Watchlist), rebuild the rest
  wrap.innerHTML = `
    <button class="chip" data-cat="all">All</button>
    <button class="chip chip-watchlist" data-cat="watchlist">★ Watchlist</button>`;
  for (const cat of cats) {
    const btn = document.createElement('button');
    btn.className = 'chip';
    btn.dataset.cat = cat.toLowerCase();
    btn.textContent = `${catIcon(cat)} ${cat}`;
    wrap.appendChild(btn);
  }
  wrap.querySelectorAll('.chip').forEach(chip => {
    if (chip.dataset.cat === S.activeCategory) chip.classList.add('active');
    chip.addEventListener('click', () => {
      S.activeCategory = chip.dataset.cat;
      S.brandFilter = {};
      S.modelFilter = {};
      wrap.querySelectorAll('.chip').forEach(c=>c.classList.remove('active'));
      chip.classList.add('active');
      updateSidebarSections();
      rebuildSidebar();
      applyFilters();
      renderCards();
      updateClearFiltersBtn();
    });
  });
}

// ── Site options ──────────────────────────────────────────────────────────
function rebuildSiteOptions() {
  const sites = [...new Set(S.items.map(i=>i.site.split('/')[0]).filter(Boolean))].sort();
  const sel = document.getElementById('site-select');
  const cur = sel.value;
  sel.innerHTML = '<option value="all">All Sites</option>';
  for (const s of sites) {
    const opt = document.createElement('option');
    opt.value = s; opt.textContent = s;
    sel.appendChild(opt);
  }
  if ([...sel.options].some(o=>o.value===cur)) sel.value = cur;
}

// ── Sidebar: brands & models ──────────────────────────────────────────────
function getCategoryFilteredItems() {
  let list = [...S.items];
  if (S.activeCategory === 'watchlist') {
    list = list.filter(i => i.keyword && i.keyword !== '');
  } else if (S.activeCategory !== 'all') {
    list = list.filter(i=>(i.category||'').toLowerCase()===S.activeCategory);
  }
  if (S.activeSite !== 'all') {
    list = list.filter(i=>i.site.startsWith(S.activeSite));
  }
  return list;
}

function updateSidebarSections() {
  const onWatchlist = S.activeCategory === 'watchlist';
  document.getElementById('sidebar-watchlist-section').classList.toggle('hidden', !onWatchlist);
  document.getElementById('sidebar-brand-section').classList.toggle('hidden', onWatchlist);
  document.getElementById('sidebar-model-section').classList.toggle('hidden', onWatchlist);
}

function rebuildSidebar() {
  const base = getCategoryFilteredItems();

  // ── Brands (opt-in: unchecked by default) ──
  const brandCounts = {};
  for (const item of base) {
    const b = item._brand;
    if (!b) continue;
    brandCounts[b] = (brandCounts[b]||0) + 1;
  }
  const brandKeys = Object.keys(brandCounts).sort();

  const brandList = document.getElementById('brand-list');
  brandList.innerHTML = '';

  if (brandKeys.length === 0) {
    brandList.innerHTML = '<div class="sidebar-empty">No brands found</div>';
  } else {
    for (const bk of brandKeys) {
      const checked = S.brandFilter[bk] === true;
      const label = BRAND_DISPLAY[bk] || (bk.charAt(0).toUpperCase()+bk.slice(1));
      const row = makeCheckRow(label, brandCounts[bk], checked, (val) => {
        S.brandFilter[bk] = val;
        // Clean up model selections for brands that got unchecked
        if (!val) {
          for (const mk of Object.keys(S.modelFilter)) {
            if (mk.startsWith(bk + '|')) delete S.modelFilter[mk];
          }
        }
        rebuildModelList(base);
        applyFilters();
        renderCards();
        updateClearFiltersBtn();
      });
      brandList.appendChild(row);
    }
  }

  rebuildModelList(base);
}

function rebuildModelList(base) {
  const checkedBrands = Object.keys(S.brandFilter).filter(k => S.brandFilter[k] === true);
  const modelList = document.getElementById('model-list');

  if (checkedBrands.length === 0) {
    modelList.innerHTML = '<div class="sidebar-empty">Select a brand above</div>';
    return;
  }

  // Only show models belonging to checked brands
  const modelCounts = {};
  for (const item of base) {
    const bk = item._brand;
    if (!bk || !checkedBrands.includes(bk)) continue;
    const mk = item._model;
    if (!mk) continue;
    const key = `${bk}|${mk}`;
    modelCounts[key] = (modelCounts[key]||0) + 1;
  }
  const modelKeys = Object.keys(modelCounts).sort((a,b)=>a.localeCompare(b));

  modelList.innerHTML = '';
  if (modelKeys.length === 0) {
    modelList.innerHTML = '<div class="sidebar-empty">No models available</div>';
    return;
  }
  for (const mk of modelKeys) {
    const checked = S.modelFilter[mk] === true;
    const [, modelName] = mk.split('|');
    const row = makeCheckRow(modelName, modelCounts[mk], checked, (val) => {
      S.modelFilter[mk] = val;
      applyFilters();
      renderCards();
      updateClearFiltersBtn();
    });
    modelList.appendChild(row);
  }
}

function makeCheckRow(label, count, checked, onChange) {
  const row = document.createElement('label');
  row.className = 'check-item';
  row.innerHTML = `
    <input type="checkbox" ${checked?'checked':''}>
    <span class="check-label" title="${escHtml(label)}">${escHtml(label)}</span>
    <span class="check-count">${count}</span>`;
  row.querySelector('input').addEventListener('change', e => onChange(e.target.checked));
  return row;
}

function updateClearFiltersBtn() {
  const hasFilter =
    Object.values(S.brandFilter).some(v=>v===true) ||
    Object.values(S.modelFilter).some(v=>v===true) ||
    S.searchQuery || S.activeCategory!=='all' || S.activeSite!=='all';
  document.getElementById('btn-clear-filters').classList.toggle('hidden', !hasFilter);
}

function clearAllFilters() {
  S.brandFilter = {};
  S.modelFilter = {};
  S.searchQuery = '';
  S.activeCategory = 'all';
  S.activeSite = 'all';
  document.getElementById('search-input').value = '';
  document.getElementById('site-select').value = 'all';
  document.getElementById('category-chips').querySelectorAll('.chip').forEach(c => {
    c.classList.toggle('active', c.dataset.cat==='all');
  });
  rebuildSidebar();
  applyFilters();
  renderCards();
  updateClearFiltersBtn();
}

// ── Filter & sort ─────────────────────────────────────────────────────────
function applyFilters() {
  let list = [...S.items];

  if (S.activeCategory === 'watchlist') {
    list = list.filter(i => i.keyword && i.keyword !== '');
  } else if (S.activeCategory !== 'all') {
    list = list.filter(i=>(i.category||'').toLowerCase()===S.activeCategory);
  }
  if (S.activeSite !== 'all') {
    list = list.filter(i=>i.site.startsWith(S.activeSite));
  }
  if (S.searchQuery) {
    const q = S.searchQuery.toLowerCase();
    list = list.filter(i=>
      i.title.toLowerCase().includes(q) ||
      (i.keyword||'').toLowerCase().includes(q) ||
      (i.location||'').toLowerCase().includes(q)
    );
  }

  // Brand filter (opt-in: if any brand is checked, show only those)
  const checkedBrands = Object.keys(S.brandFilter).filter(k => S.brandFilter[k] === true);
  if (checkedBrands.length > 0) {
    list = list.filter(i => i._brand && checkedBrands.includes(i._brand));
  }

  // Model filter (opt-in: if any model is checked, narrow to those models)
  const checkedModels = Object.keys(S.modelFilter).filter(k => S.modelFilter[k] === true);
  if (checkedModels.length > 0) {
    list = list.filter(i => {
      if (!i._brand || !i._model) return false;
      return checkedModels.includes(`${i._brand}|${i._model}`);
    });
  }

  // Sort
  if (S.sortBy==='newest') {
    list.sort((a,b)=>(b.first_seen||0)-(a.first_seen||0));
  } else if (S.sortBy==='oldest') {
    list.sort((a,b)=>(a.first_seen||0)-(b.first_seen||0));
  } else if (S.sortBy==='date_asc') {
    list.sort((a,b)=>_parseDate(a.date)-_parseDate(b.date));
  } else if (S.sortBy==='date_desc') {
    list.sort((a,b)=>_parseDate(b.date)-_parseDate(a.date));
  } else if (S.sortBy==='price_asc') {
    list.sort((a,b)=>parsePrice(a.price)-parsePrice(b.price));
  } else if (S.sortBy==='price_desc') {
    list.sort((a,b)=>parsePrice(b.price)-parsePrice(a.price));
  }

  S.filtered = list;
  S.page = 1;
  document.getElementById('results-count').textContent =
    `${list.length} item${list.length!==1?'s':''}`;
}

// ── Card rendering ────────────────────────────────────────────────────────
function createCard(item) {
  const key = itemKey(item);
  const isNew = S.newKeys.has(key);
  const div = document.createElement('div');
  div.className = `card${isNew?' card-new':''}`;
  div.dataset.itemKey = key;

  const icon = catIcon(item.category);
  // Local img-cache paths are served directly; remote URLs go through proxy (avoids ORB)
  const imgSrc = item.image_url
    ? (item.image_url.startsWith('/')
        ? item.image_url
        : `/api/img?url=${encodeURIComponent(item.image_url)}`)
    : null;
  const imgHtml = imgSrc
    ? `<img src="${imgSrc}" alt="" loading="lazy"
           onerror="this.parentNode.innerHTML='<div class=\\'img-fallback\\'>${icon}</div>'">`
    : `<div class="img-fallback">${icon}</div>`;

  const displayTitle = cleanTitle(item);
  const docTags = extractDocTags(item.title);
  const condition = extractCondition(item.title);

  div.innerHTML = `
    <div class="card-image">
      ${imgHtml}
      ${isNew?'<span class="badge-new">NEW</span>':''}
    </div>
    <div class="card-body">
      <h3 class="card-title" title="${escHtml(item.title)}">${escHtml(displayTitle)}</h3>
      <div class="card-tags">
        <span class="site-badge ${siteCls(item.site)}">${escHtml(siteLabel(item.site))}</span>
        ${item.category?`<span class="cat-badge">${icon} ${escHtml(item.category)}</span>`:''}
        ${item.grade   ?`<span class="grade-badge grade-${escHtml(item.grade)}">Grade ${escHtml(item.grade)}</span>`:''}
        ${item.keyword ?`<span class="kw-badge">${escHtml(item.keyword.toUpperCase())}</span>`:''}
        ${docTags.map(d=>`<span class="doc-badge doc-${d.has?'yes':'no'}">${d.doc} ${d.has?'✓':'✗'}</span>`).join('')}
        ${condition?`<span class="doc-badge cond-badge">Kondisi: ${escHtml(condition)}</span>`:''}
      </div>
      <div class="card-details">
        ${item.price       ?`<span class="price">${escHtml(item.price)}</span>`:''}
        ${item.highest_bid ?`<span class="highest-bid">↑ ${escHtml(item.highest_bid)}</span>`:''}
        ${item.lot         ?`<span class="detail-item">📦 Lot ${escHtml(item.lot)}</span>`:''}
        ${item.location    ?`<span class="detail-item">📍 ${escHtml(item.location)}</span>`:''}
        ${item.date        ?`<span class="detail-item">📅 ${escHtml(fmtDate(item.date))}</span>`:''}
      </div>
      <div class="card-footer">
        ${item.url?`<a class="view-btn" href="${escHtml(item.url)}" target="_blank" rel="noopener">View Listing →</a>`:''}
      </div>
    </div>`;

  return div;
}

function renderCards() {
  const grid = document.getElementById('card-grid');
  grid.className = `card-grid ${S.viewMode}-view`;
  grid.innerHTML = '';

  if (S.filtered.length === 0) {
    grid.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📭</div>
        <div class="empty-title">No results${S.searchQuery||S.activeCategory!=='all'?' match your filters':' yet'}</div>
        <div class="empty-sub">${S.items.length===0
          ?'Click <strong>⟳ Refresh</strong> to run the first scan'
          :'Try changing or clearing your filters'}</div>
      </div>`;
    return;
  }

  const limit   = S.pageSize > 0 ? S.page * S.pageSize : S.filtered.length;
  const visible = S.filtered.slice(0, limit);
  const frag = document.createDocumentFragment();
  visible.forEach(item => frag.appendChild(createCard(item)));
  grid.appendChild(frag);

  // "Load more" button (not shown when pageSize = 0 / All)
  if (S.pageSize > 0 && visible.length < S.filtered.length) {
    const remaining = S.filtered.length - visible.length;
    const btn = document.createElement('button');
    btn.className = 'load-more-btn';
    btn.textContent = `Load ${Math.min(remaining, S.pageSize)} more  (${remaining} remaining)`;
    btn.addEventListener('click', () => {
      S.page++;
      renderCards();
      btn.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    grid.appendChild(btn);
  }

  // Auto-clear "new" badges after 5 seconds
  grid.querySelectorAll('.card-new').forEach(card => {
    setTimeout(() => {
      S.newKeys.delete(card.dataset.itemKey);
      card.classList.remove('card-new');
      const badge = card.querySelector('.badge-new');
      if (badge) badge.remove();
      const el = document.getElementById('new-count');
      if (S.newKeys.size > 0) {
        el.textContent = `🟢 ${S.newKeys.size} new`;
      } else {
        el.classList.add('hidden');
      }
    }, 5000);
  });
}

// ── Toast ─────────────────────────────────────────────────────────────────
let _toastTimer = null;
function showToast(msg, isError=false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast' + (isError?' error-toast':'');
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(()=>{ el.className='toast hidden'; }, 4000);
}

// ── Auto-refresh countdown ────────────────────────────────────────────────
function startCountdown() {
  stopCountdown();
  if (!S.nextRefreshAt) return;
  const el = document.getElementById('countdown');
  el.classList.remove('hidden');
  S.countdownTimer = setInterval(() => {
    const sec = Math.max(0, Math.round((S.nextRefreshAt - Date.now())/1000));
    el.textContent = `⏱ ${fmtCountdown(sec)}`;
    if (sec <= 0) {
      stopCountdown();
      triggerRefresh().then(()=>{ if(S.autoRefreshMin>0) scheduleNext(); });
    }
  }, 1000);
}
function stopCountdown() {
  clearInterval(S.countdownTimer);
  document.getElementById('countdown').classList.add('hidden');
}
function scheduleNext() {
  if (S.autoRefreshMin <= 0) { stopCountdown(); return; }
  S.nextRefreshAt = Date.now() + S.autoRefreshMin*60*1000;
  startCountdown();
}

// ── Sidebar toggle ────────────────────────────────────────────────────────
function initSidebarToggle() {
  const btn = document.getElementById('btn-sidebar-toggle');
  const sidebar = document.getElementById('sidebar');
  let open = true;
  // start collapsed on mobile
  if (window.innerWidth <= 700) { sidebar.classList.add('collapsed'); open=false; }

  btn.addEventListener('click', () => {
    open = !open;
    sidebar.classList.toggle('collapsed', !open);
  });
}

// ── Init ──────────────────────────────────────────────────────────────────
function init() {
  initSidebarToggle();
  initNotifications();
  initWatchlistUI();

  document.getElementById('btn-refresh').addEventListener('click', () => {
    triggerRefresh();
  });

  document.getElementById('search-input').addEventListener('input', e => {
    S.searchQuery = e.target.value.trim();
    applyFilters(); renderCards(); updateClearFiltersBtn();
  });

  document.getElementById('site-select').addEventListener('change', e => {
    S.activeSite = e.target.value;
    rebuildSidebar(); applyFilters(); renderCards(); updateClearFiltersBtn();
  });

  document.getElementById('sort-select').addEventListener('change', e => {
    S.sortBy = e.target.value;
    applyFilters(); renderCards();
  });

  document.getElementById('autorefresh-select').addEventListener('change', e => {
    S.autoRefreshMin = parseInt(e.target.value,10)||0;
    stopCountdown();
    if (S.autoRefreshMin > 0) scheduleNext();
  });

  ['grid','list','compact'].forEach(mode => {
    document.getElementById(`btn-view-${mode}`).addEventListener('click', () => {
      S.viewMode = mode;
      ['grid','list','compact'].forEach(m =>
        document.getElementById(`btn-view-${m}`).classList.toggle('active', m === mode)
      );
      renderCards();
    });
  });

  document.getElementById('pagesize-select').addEventListener('change', e => {
    S.pageSize = parseInt(e.target.value, 10) || 0;
    S.page = 1;
    renderCards();
  });

  document.getElementById('btn-clear-filters').addEventListener('click', clearAllFilters);
  document.getElementById('btn-clear-brands').addEventListener('click', () => {
    S.brandFilter = {};
    rebuildSidebar(); applyFilters(); renderCards(); updateClearFiltersBtn();
  });
  document.getElementById('btn-clear-models').addEventListener('click', () => {
    S.modelFilter = {};
    rebuildSidebar(); applyFilters(); renderCards(); updateClearFiltersBtn();
  });

  fetchItems().then(() => {
    // After initial load, poll for a few minutes to pick up background image caching.
    // Background caching bumps last_updated when it finishes.
    let _knownTs = null;
    let _imgPollCount = 0;
    const _imgPoll = setInterval(async () => {
      _imgPollCount++;
      try {
        const s = await fetch('/api/status').then(r => r.json());
        if (_knownTs === null) { _knownTs = s.last_updated; }
        else if (s.last_updated !== _knownTs && !s.is_scraping) {
          _knownTs = s.last_updated;
          await fetchItems();
        }
      } catch {}
      if (_imgPollCount >= 12) clearInterval(_imgPoll); // stop after ~2 min
    }, 10000);
  });

  // Refresh "Updated X ago" every 30s
  setInterval(() => {
    fetch('/api/status').then(r=>r.json()).then(s=>{
      const el = document.getElementById('last-updated');
      el.textContent = s.last_updated ? `Updated ${fmtAge(s.last_updated)}` : '—';
    }).catch(()=>{});
  }, 30000);
}

// ── Push notifications ────────────────────────────────────────────────────────
let _swReg = null;

function urlBase64ToUint8Array(base64String) {
  const pad = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}

async function initNotifications() {
  const btn = document.getElementById('btn-notify');
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    btn.style.display = 'none';
    return;
  }

  // Register SW
  try {
    _swReg = await navigator.serviceWorker.register('/sw.js');
  } catch {
    btn.style.display = 'none';
    return;
  }

  // Sync button state to current permission
  async function syncBtn() {
    const perm = Notification.permission;
    if (perm === 'denied') {
      btn.textContent = '🔕';
      btn.title = 'Notifications blocked — allow in browser settings';
      btn.classList.add('notify-blocked');
      return;
    }
    const sub = await _swReg.pushManager.getSubscription();
    if (sub) {
      btn.textContent = '🔔';
      btn.title = 'Notifications ON — click to disable';
      btn.classList.add('notify-on');
      btn.classList.remove('notify-off');
    } else {
      btn.textContent = '🔕';
      btn.title = 'Click to enable push notifications';
      btn.classList.remove('notify-on');
      btn.classList.add('notify-off');
    }
  }
  await syncBtn();

  btn.addEventListener('click', async () => {
    const sub = await _swReg.pushManager.getSubscription();
    if (sub) {
      // Turn off
      await sub.unsubscribe();
      await fetch('/api/unsubscribe', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(sub.toJSON()) });
      await syncBtn();
      return;
    }
    // Turn on
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { await syncBtn(); return; }
    try {
      const res = await fetch('/api/vapid-public-key');
      const { key } = await res.json();
      const newSub = await _swReg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key),
      });
      await fetch('/api/subscribe', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(newSub.toJSON()) });
      await syncBtn();
      showToast('🔔 Push notifications enabled');
    } catch (e) {
      showToast('⚠️ Could not enable notifications', true);
    }
  });
}

document.addEventListener('DOMContentLoaded', init);

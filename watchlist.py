#!/usr/bin/env python3
"""
Auction Watchlist Monitor
Monitors lelang.go.id, ibid.astra.co.id, and jba.co.id for items on your watchlist.

  lelang.go.id   → public REST API  (no auth)
  ibid.astra.co.id → REST API with auto-discovered subscription key
  jba.co.id       → Playwright DOM scraping (timedauction.jba.co.id)

Usage:
    python watchlist.py                    # Run all sites
    python watchlist.py --site lelang      # One site: lelang | ibid | jba
    python watchlist.py --discover         # Print all API calls made (debug)
"""

import asyncio
import hashlib
import html
import json
import re
import sys
import argparse
from dataclasses import dataclass, asdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional
from urllib.parse import quote_plus

from playwright.async_api import async_playwright, Page

# ─── WATCHLIST ───────────────────────────────────────────────────────────────
# Keywords are stored in watchlist.json (editable via the web UI).
# The list below is the fallback if the file is missing.

_WATCHLIST_FILE = Path(__file__).parent / "watchlist.json"

_WATCHLIST_FALLBACK = [
    "xjr900", "ninja 250", "cbr 600", "yamaha r1",
    "hayabusa", "bmw gs", "iphone",
]


def load_watchlist() -> list[str]:
    try:
        data = json.loads(_WATCHLIST_FILE.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return [str(k).strip() for k in data if str(k).strip()]
    except Exception:
        pass
    return list(_WATCHLIST_FALLBACK)


WATCHLIST: list[str] = load_watchlist()

# iBid: search terms used to pull lots from the API (no keyword filter applied —
# every result is kept; these just cover the brands we care about)
IBID_FETCH_TERMS = [
    # Motorcycles
    "yamaha", "kawasaki", "honda", "suzuki", "bmw", "triumph", "ducati", "ktm",
    "vespa", "royal enfield",
    # Cars / light trucks
    "toyota", "daihatsu", "mitsubishi", "nissan", "isuzu", "mazda", "wuling",
    "subaru", "lexus", "dfsk",
    # Electronics
    "apple", "iphone", "samsung", "xiaomi", "oppo",
]

# lelang categories to fetch (no search term — pull entire category)
LELANG_CATEGORIES = ["Motor", "Elektronik", "Mobil", "Lifestyle"]

MAX_PAGES = 20   # safety cap per category / per search term

OUTPUT_DIR   = Path("results")
IMG_CACHE_DIR = OUTPUT_DIR / "img-cache"

# ─── DATA MODEL ──────────────────────────────────────────────────────────────

@dataclass
class AuctionItem:
    site: str
    title: str
    price: str = ""
    url: str = ""
    lot: str = ""
    location: str = ""
    date: str = ""
    keyword: str = ""
    grade: str = ""
    category: str = ""    # Motor, Elektronik, Mobil, Lifestyle, …
    image_url: str = ""   # thumbnail if available
    highest_bid: str = "" # current highest bid (requires login)
    # lelang.go.id: `date` is the bidding end; joining needs the deposit paid
    # before `deposit_deadline`, which is the real last moment to get in
    deposit: str = ""
    deposit_deadline: str = ""
    seller: str = ""
    # lelang.go.id detail (landing-page/info): only fetched once per lot
    year: str = ""
    ownership: str = ""      # "STNK", "BPKB", "STNK & BPKB", "" = not stated
    ownership_no: str = ""
    doc_stnk: str = ""       # "ada" / "tidak" / "" (not stated)
    doc_bpkb: str = ""
    plate: str = ""
    color: str = ""
    seller_org: str = ""     # e.g. "Komisi Pemberantasan Korupsi"
    start_date: str = ""     # iBid: bidding opens (`date` is when it closes)
    sold: bool = False       # iBid: auction_status_sold
    note: str = ""           # iBid description, plain text (often legal warnings)


def keyword_match(text: str) -> Optional[str]:
    """Return the first watchlist keyword found in text, or None.

    Keywords ending in a digit use boundary matching to prevent false positives:
      "r1"    must not match "r15"  (digit follows → reject)
      "cbr250" must not match "cbr2500" (digit follows → reject)
      "cbr 250" SHOULD match "CBR 250RR" (letter follows → allow)
      "ninja 250" SHOULD match "Ninja 250cc" (letter follows → allow)
    Lookbehind also prevents matching mid-word (e.g. "er1" matching "r1").
    """
    # "/" and "_" become spaces and whitespace collapses, so "vespa gts" matches
    # "Merk/Type VESPA/GTS 300" and "royal enfield" matches "Royal  Enfield"
    t = re.sub(r"\s+", " ", re.sub(r"[/_]", " ", text.lower()))
    for kw in WATCHLIST:
        kw_lower = kw.lower()
        if re.search(r'\d$', kw_lower):
            # Don't match if the keyword's trailing digit is immediately followed
            # by another digit (e.g. "r1" in "r15", "900" in "9000")
            pattern = r'(?<![a-z0-9])' + re.escape(kw_lower) + r'(?!\d)'
            if re.search(pattern, t):
                return kw
        else:
            if kw_lower in t:
                return kw
    return None


def fmt_price(raw) -> str:
    if not raw:
        return ""
    try:
        return f"Rp {int(float(str(raw))):,.0f}"
    except Exception:
        return str(raw)


WIB = timezone(timedelta(hours=7))


def unix_to_date(ts) -> str:
    """Auction sites are in WIB; the PC may not be (it runs on UTC+8)."""
    try:
        return datetime.fromtimestamp(int(ts), WIB).strftime("%Y-%m-%d %H:%M")
    except Exception:
        return str(ts)


# ─── Image caching (lelang images require a real browser session) ─────────────

async def _cache_images_with_browser(pw, items: list, base_url: str):
    """
    Download image URLs using a Playwright browser context (which carries
    session cookies) and cache them locally.  Updates item.image_url in-place
    to point to the local /img-cache/ path.
    """
    to_fetch = [i for i in items if i.image_url and not i.image_url.startswith("/img-cache/")]
    if not to_fetch:
        return

    IMG_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    browser = await pw.chromium.launch(headless=True)
    context = await browser.new_context(
        user_agent="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    )
    page = await context.new_page()
    try:
        # Full homepage load to establish TLS session and cookies
        await page.goto(base_url, wait_until="networkidle", timeout=25000)
        await asyncio.sleep(1)
    except Exception:
        pass

    for item in to_fetch:
        url = item.image_url
        # Derive extension from URL or from path before size suffix
        url_for_ext = url.rsplit("/", 1)[0] if url.count("/") > 4 else url
        ext = url_for_ext.rsplit(".", 1)[-1].split("?")[0][:4] or "jpg"
        filename = hashlib.md5(url.encode()).hexdigest() + "." + ext
        cache_path = IMG_CACHE_DIR / filename
        if cache_path.exists():
            item.image_url = f"/img-cache/{filename}"
            continue
        try:
            resp = await context.request.get(
                url, timeout=10000,
                headers={"Referer": base_url, "Accept": "image/webp,image/*,*/*"}
            )
            body = await resp.body()
            ct = resp.headers.get("content-type", "")
            if "image" in ct and len(body) > 500:
                cache_path.write_bytes(body)
                item.image_url = f"/img-cache/{filename}"
            else:
                item.image_url = ""
        except Exception:
            item.image_url = ""

    await browser.close()


# ─── Lelang authentication (saved session for bid-history checks) ────────────

LELANG_AUTH_FILE = Path(__file__).parent / "lelang_auth.json"
LELANG_BIDDING   = "https://bidding.lelang.go.id/api/v1/pelaksanaan/lelang"
LELANG_AUTH_API  = "https://api-auth.lelang.go.id"

_BIDDING_HEADERS = {
    "Accept":  "application/json",
    "Origin":  "https://lelang.go.id",
    "Referer": "https://lelang.go.id/",
}


def _load_lelang_auth() -> dict:
    try:
        return json.loads(LELANG_AUTH_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save_lelang_auth(data: dict):
    LELANG_AUTH_FILE.write_text(json.dumps(data, indent=2, ensure_ascii=False))


async def login_lelang(pw) -> bool:
    """Open a visible browser so the user can log in to lelang.go.id.
    Captures the JWT + cookies and saves to lelang_auth.json."""
    print("\n  Opening browser — please log in to lelang.go.id…")
    browser = await pw.chromium.launch(headless=False)
    ctx = await browser.new_context(
        user_agent="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                   "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    )
    page = await ctx.new_page()
    token: Optional[str] = None

    async def on_response(r):
        nonlocal token
        if "api/token" in r.url and r.status == 200:
            try:
                d = await r.json()
                t = d.get("token")
                if t:
                    token = t
            except Exception:
                pass

    page.on("response", on_response)
    await page.goto("https://lelang.go.id/login", timeout=30000)

    print("  Waiting for login (up to 3 minutes)…")
    for _ in range(180):
        if token:
            break
        await asyncio.sleep(1)

    if token:
        cookies = await ctx.cookies()
        _save_lelang_auth({"token": token, "cookies": cookies})
        print("  ✓ Login successful — session saved to lelang_auth.json")
    else:
        print("  ✗ Login not detected — timed out.")

    await browser.close()
    return bool(token)


async def _refresh_token(ctx) -> Optional[str]:
    """Use saved cookies to get a fresh JWT from api-auth.lelang.go.id."""
    try:
        r = await ctx.request.post(
            f"{LELANG_AUTH_API}/api/token/refresh",
            headers={**_BIDDING_HEADERS, "Content-Type": "application/json"},
            timeout=10000,
        )
        if r.status == 200:
            d = await r.json()
            return d.get("token")
    except Exception:
        pass
    return None


async def _fetch_lot_bid(ctx, lot_id: str, token: str) -> Optional[int]:
    """Return the current highest bid (int rupiah) for a lelang lot, or None."""
    auth_headers = {**_BIDDING_HEADERS, "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json"}
    try:
        # Join the bidding room (read-only; does not require deposit)
        r = await ctx.request.post(
            f"{LELANG_BIDDING}/mulai-sesi",
            data=json.dumps({"auctionId": lot_id}),
            headers=auth_headers,
            timeout=8000,
        )
        if r.status != 200:
            return None
    except Exception:
        return None
    try:
        r = await ctx.request.get(
            f"{LELANG_BIDDING}/{lot_id}/riwayat",
            headers=auth_headers,
            timeout=8000,
        )
        d = await r.json()
        bids = d.get("data") or []
        if bids:
            return int(bids[0]["bidAmount"])
    except Exception:
        pass
    return None


# ─── SCRAPER: lelang.go.id (pure REST API, no browser) ───────────────────────

LELANG_API         = "https://api.lelang.go.id/api/v1/landing-page/katalog-lot-lelang"
LELANG_DETAIL_BASE = "https://lelang.go.id/kpknl/"  # + {kpknl_id}/detail-auction/{lot_id}
LELANG_FALLBACK    = "https://www.lelang.go.id"


def lelang_url(item: dict) -> str:
    """Build the correct lelang.go.id detail URL.
    Pattern: /kpknl/{unitKerjaId}/detail-auction/{lotLelangId}
    """
    lot_id  = item.get("lotLelangId") or ""
    kpknl_id = item.get("unitKerjaId") or ""
    if kpknl_id and lot_id:
        return f"{LELANG_DETAIL_BASE}{kpknl_id}/detail-auction/{lot_id}"
    if lot_id:
        return f"https://www.lelang.go.id/lelang/{lot_id}"
    return LELANG_FALLBACK


def lelang_image(item: dict) -> str:
    """Return a thumbnail URL for a lelang lot served from file.lelang.go.id.

    The API returns fileUrl as "/uploads/{folder}/{fileName}".
    The actual public CDN is: file.lelang.go.id/lelang/{folder}/{fileName}/{size}
    """
    photos = item.get("photos") or []
    cover = next((p for p in photos if p.get("iscover")), photos[0] if photos else None)
    if not cover:
        return ""
    f = cover.get("file") or {}
    folder    = f.get("folder", "")   # e.g. "photo_barang/2026/01/31"
    file_name = f.get("fileName", "")
    if folder and file_name:
        return f"https://file.lelang.go.id/lelang/{folder}/{file_name}/400"
    # Fallback: strip /uploads prefix from fileUrl and use CDN
    file_url = f.get("fileUrl", "")
    if file_url:
        path = file_url.lstrip("/").removeprefix("uploads/")
        return f"https://file.lelang.go.id/lelang/{path}/400"
    return ""


LELANG_INFO_API = "https://api.lelang.go.id/api/v1/landing-page/info/"
_LELANG_DETAIL_CACHE = Path(__file__).parent / "results" / "lelang_details_v2.json"

_NEG = r"(?:TIDAK|TDK|TAK|HILANG|BELUM)"
_DOC_ALIASES = {"STNK": r"STNK\w?", "BPKB": r"B[PK]K[ABP]?B?|BPKP|BKB"}


def classify_docs(texts: list[str], stnk_fields: list[str]) -> dict:
    """Turn lelang's free-text 'bukti kepemilikan' into STNK/BPKB = ada/tidak/''.
    Examples it handles: 'BPKB ADA / STNK TIDAK ADA', 'TIDAK ADA BPKB DAN STNK',
    'STNK DAN BPKB TIDAK ADA', 'HILANG SESUAI SURAT KETERANGAN ...', 'TANPA BUKTI'."""
    text = " ; ".join(t for t in texts if t).upper()
    out = {}
    for doc, pat in _DOC_ALIASES.items():
        d = rf"(?<![A-Z])(?:{pat})(?![A-Z])"
        if not re.search(d, text):
            out[doc] = ""
            continue
        neg = (re.search(rf"{d}(?:\s*(?:DAN|&|,|/)\s*\w+)?\s*:?\s*{_NEG}", text)
               or re.search(rf"(?:{_NEG}\s+ADA|TANPA)\s+(?:\w+\s+(?:DAN|&|/)\s+)?{d}", text))
        out[doc] = "tidak" if neg else "ada"
    general_neg = re.search(r"TIDAK ADA|TANPA|HILANG|TIDAK MEMILIKI|SURAT PERNYATAAN", text)
    if general_neg:
        for doc in out:
            out[doc] = out[doc] or "tidak"
    # a real STNK number in the dedicated field beats a vague text
    if out["STNK"] != "tidak" and any(re.search(r"\d{4,}", f or "") for f in stnk_fields):
        out["STNK"] = "ada"
    return out


def _detail_from_info(data: dict) -> dict:
    content = data.get("content") or {}
    barangs = content.get("barangs") or []
    b = barangs[0] if barangs else {}
    texts = [(x.get("buktiKepemilikan") or "").strip() for x in barangs]
    stnks = [(x.get("stnk") or "").strip() for x in barangs]
    docs = classify_docs(texts, stnks)
    seller = content.get("seller") or {}
    raw = " / ".join(dict.fromkeys(t for t in texts if t and t != "-"))
    return {
        "year": str(b.get("tahun") or "").strip(),
        "ownership": raw[:160],
        "doc_stnk": docs["STNK"],
        "doc_bpkb": docs["BPKB"],
        "ownership_no": (b.get("buktiKepemilikanNo") or b.get("stnk") or "").strip(),
        "plate": (b.get("nopol") or "").strip(),
        "color": (b.get("warna") or "").strip(),
        "seller_org": (seller.get("namaOrganisasiPenjual") or seller.get("namaPenjual") or "").strip(),
    }


async def _enrich_lelang_details(req, items: list) -> None:
    """Fill year/ownership/plate/... for vehicle lots and watchlist hits.
    Details never change for a lot, so they're cached by lot id forever."""
    try:
        cache = json.loads(_LELANG_DETAIL_CACHE.read_text(encoding="utf-8"))
    except Exception:
        cache = {}
    want = [i for i in items if i.category in ("Motor", "Mobil") or i.keyword]
    todo = {i.url.rstrip("/").rsplit("/", 1)[-1] for i in want} - set(cache)
    if todo:
        print(f"    Fetching {len(todo)} lelang lot detail(s)…")
    sem = asyncio.Semaphore(6)

    async def one(lot_id: str):
        async with sem:
            try:
                r = await req.get(LELANG_INFO_API + lot_id, timeout=15000)
                if r.status == 200:
                    cache[lot_id] = _detail_from_info((await r.json()).get("data") or {})
            except Exception:
                pass

    await asyncio.gather(*(one(x) for x in todo))
    if todo:
        _LELANG_DETAIL_CACHE.parent.mkdir(exist_ok=True)
        _LELANG_DETAIL_CACHE.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    for i in want:
        d = cache.get(i.url.rstrip("/").rsplit("/", 1)[-1])
        if d:
            for k, v in d.items():
                setattr(i, k, v)


async def scrape_lelang(pw, keywords, discover: bool = False) -> list[AuctionItem]:
    """Fetch ALL lots from lelang.go.id across all categories (no keyword filter)."""
    results: list[AuctionItem] = []
    seen: set[str] = set()

    req = await pw.request.new_context(
        extra_http_headers={"Accept": "application/json"}
    )

    for category in LELANG_CATEGORIES:
        page_num = 1
        while True:
            # No search= param — pull the whole category
            url = (
                f"{LELANG_API}"
                f"?limit=50&page={page_num}"
                f"&namakategori[]={quote_plus(category)}"
            )
            if discover:
                print(f"    [API] {url}")
            try:
                resp = await req.get(url, timeout=15000)
                if resp.status != 200:
                    break
                data = await resp.json()
            except Exception as e:
                print(f"    [lelang/{category}] Error: {e}")
                break

            items = data.get("data") or []
            total_pages = data.get("totalPage", 1)

            for item in items:
                lot_id = item.get("lotLelangId") or item.get("id") or ""
                if lot_id in seen:
                    continue
                seen.add(lot_id)

                name = item.get("namaLotLelang", "").replace("<sup>", "").replace("</sup>", "")
                kw = keyword_match(name)  # empty string = not on watchlist, kept as badge

                if discover:
                    print(f"    [item keys] {list(item.keys())}")

                results.append(AuctionItem(
                    site="lelang.go.id",
                    title=name,
                    price=fmt_price(item.get("nilaiLimit")),
                    url=lelang_url(item),
                    lot=item.get("noLot") or "",
                    location=item.get("namaLokasi") or item.get("namaUnitKerja") or "",
                    date=item.get("tglSelesaiLelang") or item.get("tanggalBatasJaminan") or "",
                    deposit=fmt_price(item.get("uangJaminan")),
                    deposit_deadline=item.get("tanggalBatasJaminan") or "",
                    seller=item.get("namaUnitKerja") or "",
                    keyword=kw or "",
                    category=category,
                    image_url=lelang_image(item),
                ))

            if page_num >= total_pages or page_num >= MAX_PAGES:
                break
            page_num += 1

    # Year / STNK / plate etc. from the detail endpoint (vehicles + watchlist hits)
    try:
        await _enrich_lelang_details(req, results)
    except Exception as e:
        print(f"    [lelang/detail] Error: {e}")

    await req.dispose()

    # Cache thumbnails using a real browser session (avoids server-side TLS block)
    print("    Caching lelang thumbnails…")
    await _cache_images_with_browser(pw, results, "https://lelang.go.id")

    # Fetch current highest bids (only if user has a saved session)
    auth = _load_lelang_auth()
    if auth:
        await _fetch_all_bids(pw, results, auth)

    return results


async def _fetch_all_bids(pw, items: list, auth: dict):
    """Fetch current highest bids for upcoming lots using saved session."""
    from datetime import timezone as tz
    now = datetime.now(tz.utc)

    # Only check lots closing within 14 days that have a lotLelangId-style URL
    def closes_soon(item) -> bool:
        try:
            d = datetime.fromisoformat(item.date.replace(" ", "T"))
            if d.tzinfo is None:
                d = d.replace(tzinfo=tz.utc)
            return (d - now).days <= 14
        except Exception:
            return True  # include if date unparseable

    targets = [i for i in items if i.url and "detail-auction" in i.url and closes_soon(i)]
    if not targets:
        return

    print(f"    Fetching bid history for {len(targets)} upcoming lot(s)…")

    browser = await pw.chromium.launch(headless=True)
    ctx = await browser.new_context(
        user_agent="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                   "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    )
    # Restore saved cookies so the refresh-token flow works
    if auth.get("cookies"):
        await ctx.add_cookies(auth["cookies"])

    # Get a fresh token (saved token may be expired)
    token = await _refresh_token(ctx)
    if not token:
        token = auth.get("token")  # fall back to saved token
    if not token:
        print("    Could not refresh token — skipping bid history.")
        await browser.close()
        return

    ok = fail = 0
    for item in targets:
        # Extract lot UUID from URL: /kpknl/{id}/detail-auction/{lot_uuid}
        lot_id = item.url.rstrip("/").split("/")[-1]
        amount = await _fetch_lot_bid(ctx, lot_id, token)
        if amount is not None:
            item.highest_bid = fmt_price(amount)
            ok += 1
        else:
            fail += 1
        await asyncio.sleep(0.3)  # gentle pacing

    await browser.close()
    print(f"    Bid history: {ok} fetched, {fail} skipped")


# ─── SCRAPER: ibid.astra.co.id (REST API with auto-discovered key) ────────────

IBID_API_BASE = "https://api.ibid.astra.co.id"
IBID_SEARCH   = f"{IBID_API_BASE}/databox/v1/auction/search"
IBID_WEB_BASE = "https://www.ibid.astra.co.id"


async def _get_ibid_key(pw) -> Optional[str]:
    """Load iBid homepage with a real browser to capture the API subscription key."""
    browser = await pw.chromium.launch(headless=True)
    context = await browser.new_context(
        user_agent="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    )
    page = await context.new_page()
    key: Optional[str] = None

    async def on_request(req):
        nonlocal key
        if "api.ibid.astra.co.id" in req.url and not key:
            k = req.headers.get("ocp-apim-subscription-key")
            if k:
                key = k

    page.on("request", on_request)
    try:
        await page.goto(IBID_WEB_BASE, timeout=25000)
        # Wait until key is captured or a reasonable timeout
        for _ in range(40):
            if key:
                break
            await asyncio.sleep(0.25)
    except Exception:
        pass
    finally:
        await browser.close()

    return key


def ibid_category_path(raw_cat: str) -> str:
    m = raw_cat.upper()
    if m == "MOBIL":      return "mobil"
    if m == "MOTOR":      return "two-wheels"
    if m == "LIFESTYLE":  return "lifestyle"
    return m.lower()


def ibid_name_slug(name: str) -> str:
    s = name.lower()
    s = re.sub(r"[^a-z0-9]+", "-", s)
    return s.strip("-")


def ibid_url(item: dict) -> str:
    item_id = str(item.get("item_id") or "").strip()
    name    = item.get("item_name", "")
    cat     = item.get("item_category", "")
    if item_id and name and cat:
        return (f"{IBID_WEB_BASE}/detail-lelang"
                f"/{ibid_category_path(cat)}/{ibid_name_slug(name)}/{item_id}")
    slug = item.get("slug", "")
    return f"{IBID_WEB_BASE}/{slug}" if slug else IBID_WEB_BASE


async def scrape_ibid(pw, keywords, discover: bool = False) -> list[AuctionItem]:
    """Search ibid.astra.co.id lots via REST API (subscription key discovered from browser)."""
    results: list[AuctionItem] = []
    seen: set[str] = set()

    print("    Discovering iBid API key...")
    api_key = await _get_ibid_key(pw)
    if not api_key:
        print("    Could not discover iBid API key — skipping.")
        return results
    if discover:
        print(f"    [key] {api_key[:12]}...")

    req = await pw.request.new_context(
        extra_http_headers={
            "Ocp-Apim-Subscription-Key": api_key,
            "Accept": "application/json",
        }
    )

    for term in IBID_FETCH_TERMS:
        offset = 0
        per_page = 50
        while True:
            url = f"{IBID_SEARCH}?q={quote_plus(term)}&limit={per_page}&offset={offset}"
            if discover:
                print(f"    [API] {url}")
            try:
                resp = await req.get(url, timeout=12000)
                data = await resp.json()
            except Exception as e:
                print(f"    [ibid/{term}] Error: {e}")
                break

            payload = data.get("data") or {}
            items = payload.get("data") or [] if isinstance(payload, dict) else []
            total = payload.get("total", 0) if isinstance(payload, dict) else 0

            for item in items:
                # Use item_id (numeric) for dedup; fall back to slug
                item_id_raw = item.get("item_id") or item.get("_id", {}).get("$oid") or item.get("slug") or ""
                item_id_str = str(item_id_raw).strip()
                if item_id_str in seen:
                    continue
                seen.add(item_id_str)

                name = item.get("item_name", "")
                year = str(item.get("item_year") or "")
                full_name = f"{name} {year}".strip()
                kw = keyword_match(full_name)  # badge only — not a filter

                auction = item.get("auction") or {}
                ts = auction.get("auction_date_start")
                ts_end = auction.get("auction_date_end")
                start_date = unix_to_date(ts) if ts else ""
                auction_date = unix_to_date(ts_end) if ts_end else start_date
                sold = bool(auction.get("auction_status_sold")) or bool(auction.get("auction_status_done"))
                note = html.unescape(re.sub(r"<[^>]+>", " ", item.get("description") or ""))
                note = re.sub(r"\s+", " ", note.replace("�", " ")).strip(" -/")
                img_names = " ".join(str(x.get("ImageName") or "") for x in (item.get("images") or [])).upper()
                ownership = " & ".join(k for k in ("STNK", "BPKB") if k in img_names)
                doc_stnk = "ada" if "STNK" in img_names else ""
                doc_bpkb = "ada" if "BPKB" in img_names else ""
                auction_company = auction.get("auction_company", "")
                lot = item.get("item_lot", "")
                grade = item.get("item_grade", "")
                detail_url = ibid_url(item)

                raw_cat = item.get("item_category", "")
                category = raw_cat.capitalize() if raw_cat else ""

                results.append(AuctionItem(
                    site="ibid.astra.co.id",
                    title=full_name,
                    price=fmt_price(item.get("item_price")),
                    url=detail_url,
                    lot=str(lot),
                    location=auction_company,
                    date=auction_date,
                    keyword=kw or "",
                    grade=str(grade),
                    category=category,
                    image_url=item.get("main_thumbnail", ""),
                    year=year,
                    start_date=start_date,
                    sold=sold,
                    note=note[:400],
                    ownership=ownership,
                    doc_stnk=doc_stnk,
                    doc_bpkb=doc_bpkb,
                ))

            if not items or offset + per_page >= total or offset >= MAX_PAGES * per_page:
                break
            offset += per_page

    await req.dispose()
    return results


# ─── SCRAPER: jba.co.id (Playwright DOM — timedauction.jba.co.id) ─────────────

JBA_TIMED_URL = "https://timedauction.jba.co.id"


async def wait_for_page(page: Page, timeout: int = 12000):
    """Wait for a SPA page to be usable; falls back if networkidle times out."""
    try:
        await page.wait_for_load_state("networkidle", timeout=timeout)
    except Exception:
        try:
            await page.wait_for_load_state("load", timeout=4000)
        except Exception:
            pass
    await asyncio.sleep(1.5)


async def scrape_jba(pw, keywords, discover: bool = False) -> list[AuctionItem]:
    """Scrape timedauction.jba.co.id auction sessions for matching items."""
    results: list[AuctionItem] = []
    seen: set[str] = set()

    captured_api: list[dict] = []

    browser = await pw.chromium.launch(headless=True)
    context = await browser.new_context(
        user_agent="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    )
    page = await context.new_page()

    async def on_response(r):
        ct = r.headers.get("content-type", "")
        if "json" in ct and r.status == 200:
            try:
                d = await r.json()
                captured_api.append({"url": r.url, "data": d})
                if discover:
                    print(f"    [API] {r.url}")
            except Exception:
                pass

    page.on("response", on_response)

    try:
        await page.goto(JBA_TIMED_URL, timeout=30000)
        await wait_for_page(page)

        # Collect auction session links (/dashboard/XXXXX)
        links = await page.query_selector_all("a[href*='/dashboard/']")
        auction_urls: list[str] = []
        seen_hrefs: set[str] = set()
        for link in links[:10]:
            href = await link.get_attribute("href") or ""
            if not href.startswith("http"):
                href = JBA_TIMED_URL + href
            if href not in seen_hrefs:
                seen_hrefs.add(href)
                auction_urls.append(href)

        # Collect all cards from the main listing page (no keyword filter)
        cards = await page.query_selector_all(".card")
        for card in cards:
            try:
                text = (await card.inner_text()).strip()
                if len(text) < 5:
                    continue
                key = text[:60]
                if key in seen:
                    continue
                seen.add(key)
                kw = keyword_match(text)
                link_el = await card.query_selector("a")
                url = JBA_TIMED_URL
                if link_el:
                    href = await link_el.get_attribute("href") or ""
                    url = (JBA_TIMED_URL + href) if not href.startswith("http") else href
                results.append(AuctionItem(
                    site="jba.co.id/timed",
                    title=text[:200],
                    url=url,
                    keyword=kw or "",
                ))
            except Exception:
                continue

        # Visit each auction session page and collect all lots
        for session_url in auction_urls:
            try:
                await page.goto(session_url, timeout=20000)
                await wait_for_page(page)

                rows = await page.query_selector_all("tr, .lot-item, .vehicle-item, [class*='lot'], [class*='vehicle']")
                for row in rows[:500]:
                    try:
                        text = (await row.inner_text()).strip()
                        if len(text) < 5:
                            continue
                        key = text[:60]
                        if key in seen:
                            continue
                        seen.add(key)

                        kw = keyword_match(text)
                        link_el = await row.query_selector("a")
                        url = session_url
                        if link_el:
                            href = await link_el.get_attribute("href") or ""
                            url = (JBA_TIMED_URL + href) if href and not href.startswith("http") else (href or session_url)

                        results.append(AuctionItem(
                            site="jba.co.id/timed",
                            title=text[:200],
                            url=url,
                            keyword=kw or "",
                        ))
                    except Exception:
                        continue

            except Exception as e:
                if discover:
                    print(f"    [jba session] {session_url}: {e}")
                continue

        # Also mine any captured API responses
        for call in captured_api:
            _scan_json(call["data"], call["url"], "jba.co.id/timed", seen, results)

    except Exception as e:
        print(f"    Error: {e}")
    finally:
        await browser.close()

    return results


def _scan_json(data, url: str, site: str, seen: set[str], results: list[AuctionItem]):
    """Recursively walk a JSON blob and surface all auction items (keyword is badge only)."""
    if isinstance(data, dict):
        for key in ("data", "items", "results", "lots", "products", "units", "vehicles", "list"):
            if key in data and isinstance(data[key], list):
                for item in data[key]:
                    if not isinstance(item, dict):
                        continue
                    text = " ".join(str(v) for v in item.values() if isinstance(v, (str, int, float)))
                    dedup_key = text[:60]
                    if dedup_key in seen:
                        continue
                    seen.add(dedup_key)

                    kw = keyword_match(text)
                    title = (item.get("name") or item.get("title") or item.get("deskripsi")
                             or item.get("nama") or text[:100])
                    results.append(AuctionItem(
                        site=site,
                        title=str(title)[:200],
                        price=fmt_price(item.get("price") or item.get("harga") or item.get("nilai")),
                        url=str(item.get("url") or item.get("link") or url),
                        keyword=kw or "",
                    ))
        for v in data.values():
            if isinstance(v, (dict, list)):
                _scan_json(v, url, site, seen, results)
    elif isinstance(data, list):
        for item in data:
            _scan_json(item, url, site, seen, results)


# ─── OUTPUT ──────────────────────────────────────────────────────────────────

def print_results(items: list[AuctionItem]):
    if not items:
        print("    No items found.")
        return
    for item in items:
        tag = f"[{item.keyword.upper()}] " if item.keyword else ""
        print(f"\n    {tag}{item.title[:80]}")
        if item.grade:
            print(f"      Grade   : {item.grade}")
        if item.lot:
            print(f"      Lot     : {item.lot}")
        if item.price:
            print(f"      Price   : {item.price}")
        if item.location:
            print(f"      Location: {item.location}")
        if item.date:
            print(f"      Date    : {item.date}")
        if item.url:
            print(f"      URL     : {item.url}")


def save_results(items: list[AuctionItem]):
    OUTPUT_DIR.mkdir(exist_ok=True)
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    path = OUTPUT_DIR / f"watchlist_{ts}.json"
    with open(path, "w", encoding="utf-8") as f:
        json.dump([asdict(i) for i in items], f, ensure_ascii=False, indent=2)
    print(f"\n  Saved → {path}")


def dedupe(items: list[AuctionItem]) -> list[AuctionItem]:
    seen: set[tuple] = set()
    out: list[AuctionItem] = []
    for item in items:
        k = (item.site, item.title[:60].lower().strip())
        if k not in seen:
            seen.add(k)
            out.append(item)
    return out


# ─── MAIN ────────────────────────────────────────────────────────────────────

SCRAPERS = {
    "lelang": ("lelang.go.id",      scrape_lelang),
    "ibid":   ("ibid.astra.co.id",  scrape_ibid),
    "jba":    ("jba.co.id",         scrape_jba),
}


async def run(site_filter: Optional[str], discover: bool):
    print("=" * 64)
    print("  Auction Watchlist Monitor")
    print(f"  {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    print("=" * 64)
    kw_preview = ", ".join(WATCHLIST[:6])
    print(f"\n  Watching: {kw_preview} ... ({len(WATCHLIST)} keywords)")
    if discover:
        print("  Mode: --discover")

    all_results: list[AuctionItem] = []

    async with async_playwright() as pw:
        for key, (label, scraper) in SCRAPERS.items():
            if site_filter and site_filter != key:
                continue
            print(f"\n[{label}] Scanning...")
            try:
                items = await scraper(pw, WATCHLIST, discover)
                items = dedupe(items)
                kw_count = sum(1 for i in items if i.keyword)
                print(f"  Found {len(items)} item(s) ({kw_count} on watchlist):")
                print_results(items)
                all_results.extend(items)
            except Exception as e:
                print(f"  Fatal error: {e}")

    all_results = dedupe(all_results)
    print("\n" + "=" * 64)
    print(f"  Total unique matches: {len(all_results)}")
    print("=" * 64)

    if all_results and not discover:
        save_results(all_results)


def main():
    parser = argparse.ArgumentParser(description="Auction watchlist monitor")
    parser.add_argument(
        "--site", choices=list(SCRAPERS.keys()),
        help="Run only one site: lelang | ibid | jba"
    )
    parser.add_argument(
        "--discover", action="store_true",
        help="Print API calls for debugging"
    )
    parser.add_argument(
        "--login", action="store_true",
        help="Log in to lelang.go.id and save session for bid-history checks"
    )
    args = parser.parse_args()

    if args.login:
        async def _do_login():
            async with async_playwright() as pw:
                await login_lelang(pw)
        asyncio.run(_do_login())
        return

    asyncio.run(run(args.site, args.discover))


if __name__ == "__main__":
    main()

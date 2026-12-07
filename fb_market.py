#!/usr/bin/env python3
"""
Facebook Marketplace price reference for auction lots.

Uses a persistent browser profile (.fb-profile/, gitignored) that is logged in
once by hand. Use a secondary Facebook account: Marketplace has no API, so this
drives a real browser and Meta may checkpoint accounts that look automated.

    python fb_market.py --login                  # opens a window, log in, close it
    python fb_market.py "mitsubishi xpander 2022" # one search, prints the stats

The server calls `lookup()` from a background worker, a few searches per scan
with random pauses, and caches results for MARKET_TTL_H hours.
"""

import argparse
import json
import os
import random
import re
import statistics
import sys
import threading
import time
from pathlib import Path
from urllib.parse import quote

BASE_DIR = Path(__file__).parent
PROFILE_DIR = BASE_DIR / ".fb-profile"
CACHE_FILE = BASE_DIR / "results" / "market_cache.json"
CITY = os.getenv("FB_CITY", "jakarta")
TTL_H = float(os.getenv("MARKET_TTL_H", "24"))

_browser_lock = threading.Lock()   # one Chromium on the profile at a time
_cache_lock = threading.Lock()

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


# ─── Query building ──────────────────────────────────────────────────────────

_NOISE = re.compile(
    r"\b(merk|merek|type|tipe|unit|paket|buah|kendaraan|bermotor|roda|dua|empat|sepeda|motor|"
    r"mobil|handphone|hp|warna|berwarna|kondisi|dengan|nomor|no|polisi|di|kota|kab|adm|scrap|"
    r"rusak|berat|ringan|dilelang|apa|adanya|as|is|dan|bekas|banjir|satu|lot|btd)\b",
    re.I)


def _clean_name(item: dict) -> str:
    t = item.get("title") or ""
    if "ibid" in (item.get("site") or ""):
        t = re.sub(r"\(\s*\d{4}\s*-\s*[A-Z]+\s*\)\s*\d{4}?", " ", t)   # "(2020 - AT) 2020"
        t = t.replace(" - ", " ")
    else:
        t = re.sub(r"^\(?\s*LOT\s*\d+\s*\)?\s*[:.-]?\s*", "", t, flags=re.I)
        if "/" not in t[:70]:
            t = re.sub(r"^[A-Za-z0-9\s.,'()-]{3,60}:\s*", "", t)
        t = re.sub(r"^\(?\s*\d*\s*(\([a-z\s]+\))?\s*(unit|paket|buah|bh|set)\s+", "", t, flags=re.I)
        t = re.split(r";|\s+serta\s+|\s+beserta\s+|\s+di\s+(?:kota|kab)", t, flags=re.I)[0]
        t = re.split(r"[,;]?\s*\b(?:berwarna|warna|nomor|no\.?\s*pol|nopol|noka|nosin|imei|dengan)\b", t, flags=re.I)[0]
    t = re.sub(r"[/_,;:()]", " ", t)
    t = _NOISE.sub(" ", t)
    words, seen = [], set()
    for w in t.split():
        lw = w.lower()
        if lw in seen or re.fullmatch(r"(19|20)\d{2}", lw):
            continue
        seen.add(lw)
        words.append(lw)
    return " ".join(words[:4])


def item_year(item: dict) -> str:
    if item.get("year"):
        return str(item["year"])
    m = re.search(r"\((\d{4})\s*-\s*[A-Z]+\)", item.get("title") or "")
    return m.group(1) if m else ""


def market_query(item: dict) -> str:
    """Search phrase for a lot, '' if it isn't something we can price."""
    if (item.get("category") or "") not in ("Motor", "Mobil", "Elektronik"):
        return ""
    name = _clean_name(item)
    if len(name) < 3:
        return ""
    year = item_year(item) if item.get("category") in ("Motor", "Mobil") else ""
    return f"{name} {year}".strip()


# ─── Parsing + stats ─────────────────────────────────────────────────────────

# "Rp150.000.000" (Indonesian UI) or "IDR150,000,000" (English UI)
_PRICE = re.compile(r"(?:Rp|IDR)\s?([\d.,]+)")


def _parse_listing(text: str, href: str) -> dict | None:
    lines = [l.strip() for l in text.split("\n") if l.strip()]
    if not lines:
        return None
    m = _PRICE.search(lines[0])
    if not m:
        return None
    price = int(re.sub(r"[.,]", "", m.group(1)) or 0)
    title = next((l for l in lines[1:] if not _PRICE.search(l)), "")
    loc = ""
    idx = lines.index(title) if title in lines else -1
    if idx >= 0 and idx + 1 < len(lines):
        loc = lines[idx + 1]
    url = "https://www.facebook.com" + href.split("?")[0] if href.startswith("/") else href.split("?")[0]
    return {"price": price, "title": title, "location": loc, "url": url}


_TWO_WORD_BRANDS = {"royal enfield", "harley davidson", "mercedes benz", "land rover", "moto guzzi", "mv agusta"}


def is_placeholder_price(price: int) -> bool:
    """'Free' has no number and never parses; these are the fake numbers people
    type to hide the real price: 1, 123456, 1234567890, 111111111, 999999, 987654321."""
    s = str(price)
    if price <= 0 or len(s) < 2:
        return True
    if len(set(s)) == 1:                       # 1111111, 99999999
        return True
    if len(s) >= 5 and (s in "12345678901234567890" or s in "98765432109876543210"):
        return True                            # 23456789, 345678, 87654321
    if "1234567890".startswith(s) or "987654321".startswith(s):
        return True
    if re.fullmatch(r"(12){3,}|(123){2,}|(1234){2,}", s):   # 121212, 123123 (123000000 is real)
        return True
    return False


# Listings whose price isn't the item's cash price, or that aren't the item at all
# Anywhere in the title: the price shown is a down payment / rent, or a toy
_JUNK_ANY = re.compile(
    r"\b(dp|uang muka|kredit|over\s?kredit|oper\s?kredit|take\s?over|angsur\w*|cicil\w*|sewa|rental|"
    r"tukar tambah|miniatur|diecast)\b", re.I)
# Only as the first words: the listing sells a part, not the item ("Knalpot Ducati ...")
_JUNK_LEAD_VEHICLE = re.compile(
    r"^\W*(\d{4}\s+)?(part|parts|sparepart|spare part|onderdil|velg|knalpot|helm|jaket|spion|ban|"
    r"cover|box|kaca|lampu|jok|stiker|sticker|aksesoris|accessories|rc)\b", re.I)
_JUNK_LEAD_ELECTRONIC = re.compile(
    r"^\W*(case|casing|softcase|hardcase|lcd|charger|kabel|cable|tempered|anti\s?gores|dus|box|"
    r"housing|mesin|board|ic|baterai|battery)\b", re.I)


def _has(word: str, t: str, t_ns: str) -> bool:
    return bool(re.search(rf"(?<![a-z0-9]){re.escape(word)}(?![a-z0-9])", t)) or word.replace(" ", "") in t_ns


def _cc_numbers(t: str) -> set[str]:
    """Standalone 3-4 digit numbers that look like engine/model sizes, not years."""
    return {n for n in re.findall(r"(?<![\d.,])(\d{3,4})(?:\s?cc)?(?![\d.,])", t)
            if not re.fullmatch(r"(19|20)\d{2}", n)}


def _relevant(listing: dict, query: str, year: str, category: str) -> bool:
    t = listing["title"].lower()
    t_ns = re.sub(r"[\s\-_/.]", "", t)      # "x diavel" ~ "xdiavel", "v-2" ~ "v2"
    toks = [w for w in query.lower().split() if w != year]
    blen = 2 if " ".join(toks[:2]) in _TWO_WORD_BRANDS else 1
    brand, model = " ".join(toks[:blen]), toks[blen:]
    if not _has(brand, t, t_ns):
        return False
    if not model:
        return True
    if category == "Elektronik":            # "iphone 13" must not match "iphone 7"
        return all(_has(w, t, t_ns) for w in model)
    if not _has(model[0], t, t_ns):         # model name: "nmax", "xpander", "streetfighter"
        return False
    for w in model[1:]:
        if re.fullmatch(r"[a-z]+\d+[a-z]*", w):          # variant code: v2, r25, v4rs, m3
            if not _has(w, t, t_ns):
                return False
    # engine size: "gts 300" must not match "gts 150"
    ours = {re.sub(r"\D", "", w) for w in model if re.fullmatch(r"\d{3,4}(cc)?", w)}
    theirs = _cc_numbers(t)
    if ours and theirs and not (ours & theirs):
        return False
    return True


def _junk(listing: dict, category: str) -> bool:
    lead = _JUNK_LEAD_ELECTRONIC if category == "Elektronik" else _JUNK_LEAD_VEHICLE
    t = listing["title"]
    return bool(_JUNK_ANY.search(t) or lead.search(t))


def summarize(listings: list[dict], query: str, year: str, category: str) -> dict:
    floor = 1_000_000 if category in ("Motor", "Mobil") else 100_000
    rel = [l for l in listings if l["price"] >= floor and not is_placeholder_price(l["price"])
           and not _junk(l, category) and _relevant(l, query, year, category)]
    def years_in(t):
        return [int(y) for y in re.findall(r"(?<!\d)((?:19|20)\d{2})(?!\d)", t)]
    if year:
        y = int(year)
        same_year = [l for l in rel if y in years_in(l["title"])]
        near = [l for l in rel if any(abs(v - y) <= 2 for v in years_in(l["title"]))]
        if len(same_year) >= 3:
            pool, exact = same_year, True
        else:
            pool, exact = near, False        # +-2 years; listings without a year are dropped
    else:
        pool, exact = rel, False
    prices = sorted(l["price"] for l in pool)
    if len(prices) >= 4:   # drop "DP only" / typo outliers
        q1, q3 = prices[len(prices) // 4], prices[(3 * len(prices)) // 4]
        iqr = q3 - q1
        prices = [p for p in prices if q1 - 1.5 * iqr <= p <= q3 + 1.5 * iqr]
    out = {
        "query": query, "ts": time.time(), "n": len(prices),
        "year_exact": exact and bool(year), "total_seen": len(listings),
        "search_url": f"https://www.facebook.com/marketplace/{CITY}/search?query={quote(query)}",
    }
    if prices:
        out.update(median=int(statistics.median(prices)), low=prices[0], high=prices[-1])
        keep = set(prices)
        out["samples"] = [l for l in pool if l["price"] in keep][:6]
    # everything seen, so filters can be improved later without searching again
    out["raw"] = [{"p": l["price"], "t": l["title"][:90], "u": l["url"]} for l in listings[:60]]
    out["year"] = year
    out["category"] = category
    return out


def resummarize_cache() -> int:
    """Re-apply the current filters to stored raw listings (no Facebook traffic)."""
    with _cache_lock:
        cache = load_cache()
        n = 0
        for q, v in cache.items():
            if "raw" not in v:
                continue
            ls = [{"price": r["p"], "title": r["t"], "url": r["u"], "location": ""} for r in v["raw"]]
            new = summarize(ls, q, v.get("year", ""), v.get("category", ""))
            new["ts"] = v.get("ts", new["ts"])
            cache[q] = new
            n += 1
        CACHE_FILE.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    return n


# ─── Browser ─────────────────────────────────────────────────────────────────

def _launch(pw, headless: bool):
    return pw.chromium.launch_persistent_context(
        str(PROFILE_DIR), headless=headless, user_agent=UA, locale="id-ID",
        timezone_id="Asia/Jakarta", viewport={"width": 1280, "height": 900},
        args=["--disable-blink-features=AutomationControlled"],
    )


def is_logged_in() -> bool:
    try:
        cookies = json.loads((PROFILE_DIR / "fb_session.json").read_text())
        return bool(cookies.get("c_user"))
    except Exception:
        return False


_BLOCKED_PATHS = ("/login", "/checkpoint", "/recover", "/two_step_verification", "/confirmemail", "/auth_platform")


def _save_session_marker(ctx, usable: bool | None = None):
    c_user = any(c["name"] == "c_user" for c in ctx.cookies("https://www.facebook.com"))
    ok = c_user if usable is None else (usable and c_user)
    (PROFILE_DIR / "fb_session.json").write_text(json.dumps({"c_user": ok, "ts": time.time()}))
    return ok


def login(timeout_min: int = 20) -> bool:
    """Open a window and wait until the account is really usable: logged in AND
    past any checkpoint / password reset / 2FA screen."""
    from playwright.sync_api import sync_playwright
    PROFILE_DIR.mkdir(exist_ok=True)
    with _browser_lock, sync_playwright() as pw:
        ctx = _launch(pw, headless=False)
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto("https://www.facebook.com/")
        print("Log in to Facebook in the window, finish any checkpoint / password reset…", flush=True)
        end = time.time() + timeout_min * 60
        ok = False
        stable = 0
        while time.time() < end:
            page.wait_for_timeout(3000)
            try:
                cur = ctx.pages[-1].url if ctx.pages else ""
            except Exception:
                cur = ""
            has_cookie = any(c["name"] == "c_user" for c in ctx.cookies("https://www.facebook.com"))
            normal = cur.startswith("https://www.facebook.com") and not any(p in cur for p in _BLOCKED_PATHS)
            stable = stable + 1 if (has_cookie and normal) else 0
            if stable >= 4:          # ~12 s on a normal page, not just a redirect
                ok = True
                break
        _save_session_marker(ctx, usable=ok)
        ctx.close()
    print("Logged in." if ok else "Timed out without login.", flush=True)
    return ok


def search(query: str, scrolls: int = 3) -> list[dict]:
    """Raw Marketplace listings for a query (logged-in profile)."""
    from playwright.sync_api import sync_playwright
    url = f"https://www.facebook.com/marketplace/{CITY}/search?query={quote(query)}&exact=false"
    with _browser_lock, sync_playwright() as pw:
        ctx = _launch(pw, headless=True)
        try:
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            page.goto(url, wait_until="domcontentloaded", timeout=45000)
            if any(p in page.url for p in _BLOCKED_PATHS):
                _save_session_marker(ctx, usable=False)   # stop the worker until re-login
                raise RuntimeError(f"Facebook session not usable ({page.url.split('?')[0]})")
            try:
                page.wait_for_selector('a[href*="/marketplace/item/"]', timeout=15000)
            except Exception:
                return []
            for _ in range(scrolls):
                page.mouse.wheel(0, 2500)
                page.wait_for_timeout(random.randint(1200, 2200))
            raw = page.eval_on_selector_all(
                'a[href*="/marketplace/item/"]',
                "els => els.map(e => [e.innerText, e.getAttribute('href')])")
        finally:
            ctx.close()
    out, seen = [], set()
    for text, href in raw:
        l = _parse_listing(text or "", href or "")
        if l and l["url"] not in seen:
            seen.add(l["url"])
            out.append(l)
    return out


# ─── Cache ───────────────────────────────────────────────────────────────────

def load_cache() -> dict:
    try:
        return json.loads(CACHE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def cached(query: str, cache: dict | None = None) -> dict | None:
    c = (cache if cache is not None else load_cache()).get(query)
    if c and time.time() - c.get("ts", 0) < TTL_H * 3600:
        return c
    return None


def lookup(item: dict, force: bool = False) -> dict | None:
    q = market_query(item)
    if not q:
        return None
    if not force:
        hit = cached(q)
        if hit:
            return hit
    res = summarize(search(q), q, item_year(item), item.get("category") or "")
    with _cache_lock:
        cache = load_cache()
        cache[q] = res
        CACHE_FILE.parent.mkdir(exist_ok=True)
        CACHE_FILE.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    return res


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("query", nargs="?")
    ap.add_argument("--login", action="store_true")
    ap.add_argument("--year", default="")
    ap.add_argument("--category", default="Mobil")
    a = ap.parse_args()
    if a.login:
        sys.exit(0 if login() else 1)
    if a.query:
        ls = search(a.query)
        print(json.dumps(summarize(ls, a.query, a.year, a.category), ensure_ascii=False, indent=1))
        print(f"raw listings: {len(ls)}")
        for l in ls[:10]:
            print(" ", l["price"], "|", l["title"], "|", l["location"])

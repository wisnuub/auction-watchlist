#!/usr/bin/env python3
"""
Auction Watchlist Web Server
Serves the Steam-like UI at http://localhost:5000

Run with:  python3 server.py
"""

import asyncio
import glob
import hashlib
import json
import os
import random
import re
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, timezone

WIB = timezone(timedelta(hours=7))
from pathlib import Path

import requests
from flask import Flask, jsonify, request, send_from_directory, Response

BASE_DIR = Path(__file__).parent
STATIC_DIR = BASE_DIR / "static"
RESULTS_DIR = BASE_DIR / "results"
IMG_CACHE_DIR = RESULTS_DIR / "img-cache"

app = Flask(__name__, static_folder=str(STATIC_DIR))


# ─── Lelang image caching (server-side requests blocked by TLS fingerprinting) ─

def _cache_lelang_images_bg(items: list[dict]):
    """Background thread: download uncached lelang images via Playwright browser session.
    Updates image_url in-place on the shared items list, then signals the frontend."""
    uncached = [i for i in items
                if i.get("site") == "lelang.go.id"
                and (i.get("image_url") or "").startswith("http")
                and not i.get("image_url", "").startswith("/img-cache/")]
    if not uncached:
        return

    IMG_CACHE_DIR.mkdir(parents=True, exist_ok=True)

    async def _run():
        from playwright.async_api import async_playwright
        async with async_playwright() as pw:
            browser = await pw.chromium.launch(headless=True)
            ctx = await browser.new_context(
                user_agent="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                           "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            )
            page = await ctx.new_page()
            try:
                await page.goto("https://lelang.go.id", wait_until="networkidle", timeout=30000)
                await asyncio.sleep(1)
            except Exception:
                pass
            for item in uncached:
                raw_url = item["image_url"]
                # Old results have lelang.go.id/uploads/... which returns HTML.
                # Convert to the public file.lelang.go.id CDN format.
                if "lelang.go.id/uploads/" in raw_url:
                    path = raw_url.split("/uploads/", 1)[1]
                    fetch_url = f"https://file.lelang.go.id/lelang/{path}/400"
                else:
                    fetch_url = raw_url
                url_for_ext = fetch_url.rsplit("/", 1)[0]  # strip size suffix like /400
                ext = url_for_ext.rsplit(".", 1)[-1].split("?")[0][:4] or "jpg"
                # Cache key is based on the original URL for consistency
                filename = hashlib.md5(raw_url.encode()).hexdigest() + "." + ext
                cache_path = IMG_CACHE_DIR / filename
                if cache_path.exists():
                    item["image_url"] = f"/img-cache/{filename}"
                    continue
                try:
                    resp = await ctx.request.get(fetch_url, timeout=10000, headers={
                        "Referer": "https://lelang.go.id/",
                        "Accept": "image/webp,image/*,*/*",
                    })
                    body = await resp.body()
                    ct = resp.headers.get("content-type", "")
                    if "image" in ct and len(body) > 500:
                        cache_path.write_bytes(body)
                        item["image_url"] = f"/img-cache/{filename}"
                    else:
                        item["image_url"] = ""
                except Exception:
                    item["image_url"] = ""
            await browser.close()

    loop = asyncio.new_event_loop()
    try:
        loop.run_until_complete(_run())
        print(f"  [img-cache] Cached {len(uncached)} lelang thumbnail(s)")
        # Signal the frontend that image URLs have been updated
        with _lock:
            _state["last_updated"] = time.time()
    except Exception as e:
        print(f"  [img-cache] Error: {e}")
    finally:
        loop.close()

# ─── VAPID keys (generated once) ─────────────────────────────────────────────
VAPID_PRIVATE = "K2hLVQ5AW1XbeTKOHa_wzWubmMB6P96pyYn8E6TDCPs"
VAPID_PUBLIC  = "BB7yMqjqHmCah_iS8ecqnSofm7_KruI80EKxYAS4ESdL1lC3EFx36cTsG7L4zkGiP1h2BTVIqTiYHSbmqpkJyc0"
VAPID_EMAIL   = "mailto:watchlist@localhost"

# ─── Push subscriptions (in-memory; persisted to subscriptions.json) ──────────
_SUBS_FILE = BASE_DIR / "subscriptions.json"
_subscriptions: list[dict] = []

def _load_subscriptions():
    if _SUBS_FILE.exists():
        try:
            global _subscriptions
            _subscriptions = json.loads(_SUBS_FILE.read_text())
        except Exception:
            pass

def _save_subscriptions():
    _SUBS_FILE.write_text(json.dumps(_subscriptions, indent=2))

PUBLIC_URL = os.getenv("PUBLIC_URL", "https://watchlist.fortunamj.com")

# ─── Phone alerts via ntfy.sh ────────────────────────────────────────────────
# Topic comes from env NTFY_TOPIC or ntfy_topic.txt (gitignored: anyone who knows
# the topic can read the alerts). Each watchlist match is announced once; the
# keys already announced persist in results/notified.json, so items that start
# matching after a keyword is added still get announced, restarts don't re-send.
_NTFY_TOPIC_FILE = BASE_DIR / "ntfy_topic.txt"
_NOTIFIED_FILE = RESULTS_DIR / "notified.json"
_notify_lock = threading.Lock()


def _ntfy_topic() -> str:
    topic = os.getenv("NTFY_TOPIC", "").strip()
    if not topic and _NTFY_TOPIC_FILE.exists():
        topic = _NTFY_TOPIC_FILE.read_text(encoding="utf-8").strip()
    return topic


def _notify_key(item: dict) -> str:
    return item.get("url") or _item_key(item)


def _auction_ts(item: dict) -> float | None:
    """Last moment to join as Unix ts (lelang: deposit deadline, else the auction
    date), None if unparseable."""
    raw = (item.get("deposit_deadline") or item.get("date") or "").strip()
    if not raw:
        return None
    for fmt in ("%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%d %H:%M"):
        try:
            dt = datetime.strptime(raw, fmt)
            return (dt if dt.tzinfo else dt.replace(tzinfo=WIB)).timestamp()
        except ValueError:
            continue
    return None


def _short_title(title: str) -> str:
    t = re.sub(r"^\(?\s*\d*\s*\(satu\)\s*(unit|paket|buah)?\s*", "", title, flags=re.I)
    t = re.sub(r"^Kendaraan Bermotor Roda (Dua|Empat)\s*", "", t, flags=re.I)
    t = re.sub(r"\s+di (Kota|Kab)\b.*$", "", t, flags=re.I)
    t = t.strip(" ;,")
    return t if len(t) <= 90 else t[:87].rstrip() + "…"


def _deadline_str(item: dict) -> str:
    ts = _auction_ts(item)
    return datetime.fromtimestamp(ts, WIB).strftime("%d %b %H:%M") if ts else (item.get("date") or "?")


def _ntfy_send(topic: str, title: str, message: str, click: str, tags: list[str]):
    requests.post("https://ntfy.sh/", json={
        "topic": topic, "title": title, "message": message,
        "click": click, "tags": tags, "priority": 4,
    }, timeout=15).raise_for_status()


def _notify_matches(items: list[dict]):
    """Announce watchlist matches not announced before (ntfy + Web Push)."""
    with _notify_lock:
        try:
            notified = set(json.loads(_NOTIFIED_FILE.read_text(encoding="utf-8")))
        except Exception:
            notified = set()
        now = time.time()
        fresh = [i for i in items
                 if i.get("keyword") and not i.get("sold") and _notify_key(i) not in notified
                 and (_auction_ts(i) or now + 1) > now]   # skip auctions already over
        if not fresh:
            return

        groups: dict[str, list[dict]] = {}
        for i in fresh:
            groups.setdefault(i["keyword"].lower(), []).append(i)

        topic = _ntfy_topic()
        sent = []
        for kw, group in groups.items():
            group.sort(key=lambda i: _auction_ts(i) or float("inf"))
            lines = [f"• {_short_title(i['title'])}\n  {i.get('price') or '-'} · "
                     f"{'setor jaminan' if i.get('deposit_deadline') else 'lelang'} s/d {_deadline_str(i)} · {i.get('site','')}"
                     for i in group[:6]]
            if len(group) > 6:
                lines.append(f"… +{len(group) - 6} lagi")
            title = f"{kw.upper()}: {len(group)} lot baru" if len(group) > 1 else f"{kw.upper()}: {_short_title(group[0]['title'])}"
            click = group[0]["url"] if len(group) == 1 and group[0].get("url") else f"{PUBLIC_URL}/?filter=watchlist"
            if topic:
                try:
                    _ntfy_send(topic, title, "\n".join(lines), click, ["rotating_light"])
                except Exception as exc:
                    print(f"  [ntfy] send failed for {kw}: {exc}", flush=True)
                    continue   # not marked as notified → retried next scrape
            sent.extend(group)

        notified.update(_notify_key(i) for i in sent)
        _NOTIFIED_FILE.write_text(json.dumps(sorted(notified), ensure_ascii=False), encoding="utf-8")
        print(f"  [notify] announced {len(sent)} watchlist item(s): {', '.join(groups)}", flush=True)

    _send_push(sent)


def _send_push(new_items: list[dict]):
    """Fire Web Push notifications for new watchlist items (subscribed browsers)."""
    if not _subscriptions or not new_items:
        return
    kw_items = [i for i in new_items if i.get("keyword")]
    if not kw_items:
        return
    count = len(kw_items)
    titles = list({i["keyword"].upper() for i in kw_items})[:3]
    payload = json.dumps({
        "title": f"🏷️ {count} new watchlist item{'s' if count>1 else ''}",
        "body":  ", ".join(titles) + (" …" if len(titles) < count else ""),
        "url":   f"{PUBLIC_URL}/?filter=watchlist",
    })
    from pywebpush import webpush, WebPushException
    dead = []
    for sub in list(_subscriptions):
        try:
            webpush(
                subscription_info=sub,
                data=payload,
                vapid_private_key=VAPID_PRIVATE,
                vapid_claims={"sub": VAPID_EMAIL},
            )
        except WebPushException as e:
            if e.response and e.response.status_code in (404, 410):
                dead.append(sub)  # subscription expired
        except Exception:
            pass
    if dead:
        for d in dead:
            try: _subscriptions.remove(d)
            except ValueError: pass
        _save_subscriptions()

# ─── Shared state (thread-safe via lock) ─────────────────────────────────────

_lock = threading.Lock()
_state: dict = {
    "items": [],          # current list of AuctionItem dicts
    "prev_keys": set(),   # item keys from the previous scrape
    "new_keys": set(),    # keys that are new since the last scrape
    "last_updated": None, # float Unix timestamp
    "is_scraping": False,
    "scrape_error": None,
}

# ─── Helpers ─────────────────────────────────────────────────────────────────

def _item_key(item: dict) -> str:
    return f"{item.get('site', '')}|{item.get('title', '')[:60]}"


def _load_latest_results():
    """Read the most recent results JSON and merge into state."""
    files = sorted(RESULTS_DIR.glob("watchlist_*.json"))
    if not files:
        return
    with open(files[-1], encoding="utf-8") as f:
        new_items: list[dict] = json.load(f)

    # Assign first_seen: prefer value already in the JSON (written by scraper),
    # then value from current in-memory state, then now() for brand-new items.
    now = time.time()
    existing_ts: dict[str, float] = {
        _item_key(i): i.get("first_seen", 0)
        for i in _state["items"]
    }
    for item in new_items:
        k = _item_key(item)
        item["first_seen"] = (
            item.get("first_seen")          # already in JSON from a previous load
            or existing_ts.get(k)           # seen in current session
            or now                          # genuinely new — stamp with now
        )

    # Persist first_seen back into the JSON so it survives server restarts
    try:
        with open(files[-1], "w", encoding="utf-8") as f:
            json.dump(new_items, f, ensure_ascii=False)
    except Exception:
        pass

    with _lock:
        new_keys = {_item_key(i) for i in new_items}
        fresh_keys = new_keys - _state["prev_keys"]
        _state["new_keys"] = fresh_keys
        _state["prev_keys"] = new_keys
        _state["items"] = new_items
        _state["last_updated"] = time.time()

    # Phone alerts for watchlist matches not announced yet (outside lock)
    threading.Thread(target=_notify_matches, args=(new_items,), daemon=True).start()
    _market_auto_enqueue(new_items)

    # Cache any lelang images that still have original URLs (requires browser session)
    uncached_count = sum(1 for i in new_items
                         if i.get("site") == "lelang.go.id"
                         and (i.get("image_url") or "").startswith("http")
                         and not i.get("image_url", "").startswith("/img-cache/"))
    if uncached_count:
        print(f"  [img-cache] Scheduling background caching for {uncached_count} lelang image(s)…")
        threading.Thread(target=_cache_lelang_images_bg, args=(new_items,), daemon=True).start()


def _run_scraper():
    """Background thread: run watchlist.py and reload results."""
    with _lock:
        _state["is_scraping"] = True
        _state["scrape_error"] = None
    try:
        proc = subprocess.run(
            # same interpreter as the server (its venv has Playwright); "python3" on
            # Windows resolves to the Store stub or another install without deps
            [sys.executable, str(BASE_DIR / "watchlist.py")],
            cwd=str(BASE_DIR),
            timeout=420,
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            with _lock:
                _state["scrape_error"] = (proc.stderr or proc.stdout or "unknown error")[:400]
        _load_latest_results()
    except subprocess.TimeoutExpired:
        with _lock:
            _state["scrape_error"] = "Scraper timed out after 7 minutes"
    except Exception as exc:
        with _lock:
            _state["scrape_error"] = str(exc)
    finally:
        with _lock:
            _state["is_scraping"] = False


# ─── Facebook Marketplace price reference ────────────────────────────────────
# One background worker runs searches one at a time with random pauses, so a
# scan never hammers Facebook. Watchlist matches are queued after every scrape;
# the "Cek harga FB" button queues a single lot at the front.

import fb_market

# Kept low on purpose: 30/hour with ~10 s gaps got the account checkpointed
MARKET_MAX_PER_HOUR = int(os.getenv("MARKET_MAX_PER_HOUR", "10"))
_mq: list[dict] = []            # pending items, front = next
_mq_queries: set[str] = set()
_mq_cv = threading.Condition()
_market_state = {"current": None, "error": None, "done_times": []}


def _market_enqueue(items: list[dict], front: bool = False) -> int:
    cache = fb_market.load_cache()
    added = 0
    with _mq_cv:
        for it in items:
            q = fb_market.market_query(it)
            if not q or q in _mq_queries:
                continue
            if not front and fb_market.cached(q, cache):
                continue
            _mq_queries.add(q)
            (_mq.insert(0, it) if front else _mq.append(it))
            added += 1
        if added:
            _mq_cv.notify()
    return added


def _market_worker():
    while True:
        with _mq_cv:
            while not _mq:
                _mq_cv.wait()
            item = _mq[0]
        if not fb_market.is_logged_in():
            _market_state["error"] = "Belum login Facebook"
            time.sleep(60)
            continue
        # hourly budget
        now = time.time()
        _market_state["done_times"] = [t for t in _market_state["done_times"] if now - t < 3600]
        if len(_market_state["done_times"]) >= MARKET_MAX_PER_HOUR:
            time.sleep(60)
            continue
        q = fb_market.market_query(item)
        _market_state["current"] = q
        try:
            res = fb_market.lookup(item, force=True)
            _market_state["error"] = None
            print(f"  [fb] {q}: n={res.get('n') if res else 0} median={res.get('median') if res else '-'}", flush=True)
        except Exception as exc:
            _market_state["error"] = str(exc)[:200]
            print(f"  [fb] {q} failed: {exc}", flush=True)
            if "session" in str(exc).lower():
                time.sleep(600)   # logged out / checkpoint: back off hard
        finally:
            _market_state["done_times"].append(time.time())
            _market_state["current"] = None
            with _mq_cv:
                if _mq and _mq[0] is item:
                    _mq.pop(0)
                _mq_queries.discard(q)
        time.sleep(random.uniform(60, 150))


def _market_auto_enqueue(items: list[dict]):
    now = time.time()
    picks = [i for i in items if i.get("keyword") and not i.get("sold")
             and (_auction_ts(i) or now + 1) > now]
    n = _market_enqueue(picks)
    if n:
        print(f"  [fb] queued {n} watchlist lot(s) for price check", flush=True)


def _attach_market(items: list[dict]):
    cache = fb_market.load_cache()
    with _mq_cv:
        pending = set(_mq_queries)
    for it in items:
        q = fb_market.market_query(it)
        it["market_query"] = q
        it["market"] = cache.get(q) if q else None
        it["market_pending"] = bool(q) and q in pending


# ─── API endpoints ────────────────────────────────────────────────────────────

@app.route("/api/items")
def api_items():
    with _lock:
        items = list(_state["items"])
        new_keys = set(_state["new_keys"])
        last_updated = _state["last_updated"]
        is_scraping = _state["is_scraping"]
        error = _state["scrape_error"]

    items = [dict(i) for i in items]
    for item in items:
        item["is_new"] = _item_key(item) in new_keys
    _attach_market(items)

    return jsonify({
        "items": items,
        "total": len(items),
        "new_count": len(new_keys),
        "last_updated": last_updated,
        "is_scraping": is_scraping,
        "error": error,
    })


@app.route("/api/market/check", methods=["POST"])
def api_market_check():
    body = request.get_json(silent=True) or {}
    url = body.get("url") or ""
    with _lock:
        item = next((i for i in _state["items"] if i.get("url") == url), None)
    if not item:
        return jsonify({"error": "lot not found"}), 404
    q = fb_market.market_query(item)
    if not q:
        return jsonify({"error": "lot ini tidak bisa dicek (bukan kendaraan/elektronik)"}), 400
    _market_enqueue([item], front=True)
    with _mq_cv:
        pos = next((n for n, i in enumerate(_mq) if fb_market.market_query(i) == q), 0)
    return jsonify({"status": "queued", "query": q, "position": pos,
                    "logged_in": fb_market.is_logged_in()})


@app.route("/api/market/status")
def api_market_status():
    with _mq_cv:
        queued = len(_mq)
    return jsonify({"logged_in": fb_market.is_logged_in(), "queued": queued,
                    "current": _market_state["current"], "error": _market_state["error"],
                    "city": fb_market.CITY})


@app.route("/api/status")
def api_status():
    with _lock:
        return jsonify({
            "is_scraping": _state["is_scraping"],
            "last_updated": _state["last_updated"],
            "total": len(_state["items"]),
            "new_count": len(_state["new_keys"]),
            "error": _state["scrape_error"],
        })


_WATCHLIST_FILE = BASE_DIR / "watchlist.json"


def _read_watchlist() -> list[str]:
    try:
        data = json.loads(_WATCHLIST_FILE.read_text(encoding="utf-8"))
        return [str(k).strip() for k in data if str(k).strip()]
    except Exception:
        return []


def _write_watchlist(keywords: list[str]):
    _WATCHLIST_FILE.write_text(json.dumps(sorted(set(keywords)), indent=2, ensure_ascii=False))


@app.route("/api/watchlist", methods=["GET"])
def api_watchlist_get():
    return jsonify(_read_watchlist())


@app.route("/api/watchlist", methods=["POST"])
def api_watchlist_add():
    body = request.get_json(silent=True) or {}
    kw = str(body.get("keyword", "")).strip().lower()
    if not kw:
        return jsonify({"error": "keyword required"}), 400
    keywords = _read_watchlist()
    if kw not in keywords:
        keywords.append(kw)
        _write_watchlist(keywords)
    return jsonify(_read_watchlist())


@app.route("/api/watchlist", methods=["DELETE"])
def api_watchlist_remove():
    body = request.get_json(silent=True) or {}
    kw = str(body.get("keyword", "")).strip().lower()
    keywords = [k for k in _read_watchlist() if k != kw]
    _write_watchlist(keywords)
    return jsonify(_read_watchlist())


@app.route("/api/vapid-public-key")
def api_vapid_key():
    return jsonify({"key": VAPID_PUBLIC})


@app.route("/api/subscribe", methods=["POST"])
def api_subscribe():
    sub = request.get_json(silent=True)
    if not sub or "endpoint" not in sub:
        return jsonify({"error": "invalid subscription"}), 400
    # Avoid duplicates
    if not any(s.get("endpoint") == sub["endpoint"] for s in _subscriptions):
        _subscriptions.append(sub)
        _save_subscriptions()
    return jsonify({"status": "ok"})


@app.route("/api/watchlist/bulk", methods=["PUT"])
def api_watchlist_bulk():
    body = request.get_json(silent=True) or {}
    keywords = [str(k).strip().lower() for k in body.get("keywords", []) if str(k).strip()]
    _write_watchlist(keywords)
    return jsonify(_read_watchlist())


@app.route("/api/unsubscribe", methods=["POST"])
def api_unsubscribe():
    sub = request.get_json(silent=True)
    if sub and "endpoint" in sub:
        global _subscriptions
        _subscriptions = [s for s in _subscriptions if s.get("endpoint") != sub["endpoint"]]
        _save_subscriptions()
    return jsonify({"status": "ok"})


@app.route("/api/refresh", methods=["POST"])
def api_refresh():
    with _lock:
        if _state["is_scraping"]:
            return jsonify({"status": "already_running"})
    t = threading.Thread(target=_run_scraper, daemon=True)
    t.start()
    return jsonify({"status": "started"})


def _auto_scrape_loop():
    """Scrape shortly after startup, then every SCRAPE_INTERVAL_MIN minutes (default 30)."""
    interval = max(5, int(os.getenv("SCRAPE_INTERVAL_MIN", "30"))) * 60
    time.sleep(15)
    while True:
        with _lock:
            busy = _state["is_scraping"]
        if not busy:
            _run_scraper()
            with _lock:
                err = _state["scrape_error"]
            print(f"  Auto-scrape done: {len(_state['items'])} items" + (f" (error: {err[:120]})" if err else ""),
                  flush=True)
        time.sleep(interval)


# ─── Image proxy (avoids ERR_BLOCKED_BY_ORB for cross-origin thumbnails) ──────

PROXY_ALLOWED_HOSTS = {
    "lelang.go.id",
    "api.lelang.go.id",
    "file.lelang.go.id",
    "ibid.astra.co.id",
    "api.ibid.astra.co.id",
    "images.ibid.astra.co.id",
    "jba.co.id",
    "timedauction.jba.co.id",
}

# Referer to send per host — some CDNs validate this
PROXY_REFERERS = {
    "ibid.astra.co.id":        "https://www.ibid.astra.co.id/",
    "api.ibid.astra.co.id":    "https://www.ibid.astra.co.id/",
    "images.ibid.astra.co.id": "https://www.ibid.astra.co.id/",
    "lelang.go.id":            "https://lelang.go.id/",
    "api.lelang.go.id":        "https://lelang.go.id/",
}

# Extra headers required by specific CDNs
PROXY_EXTRA = {
    "ibid.astra.co.id":        {"Origin": "https://www.ibid.astra.co.id"},
    "api.ibid.astra.co.id":    {"Origin": "https://www.ibid.astra.co.id"},
    "images.ibid.astra.co.id": {"Origin": "https://www.ibid.astra.co.id"},
}

_LELANG_IMAGE_HOSTS = {"lelang.go.id", "api.lelang.go.id", "file.lelang.go.id"}

@app.route("/api/img")
def proxy_image():
    url = request.args.get("url", "").strip()
    if not url:
        return ("Missing url", 400)
    from urllib.parse import urlparse
    host = urlparse(url).netloc.lstrip("www.")
    if host not in PROXY_ALLOWED_HOSTS:
        return ("Host not allowed", 403)

    # Lelang blocks server-side HTTPS (TLS fingerprinting).
    # Serve from disk cache if available; otherwise return 404 immediately so
    # the browser shows the emoji fallback without waiting for a timeout.
    if host in _LELANG_IMAGE_HOSTS:
        # Cache key is always based on the original URL
        url_for_ext = url.rsplit("/", 1)[0] if host == "file.lelang.go.id" else url
        ext = url_for_ext.rsplit(".", 1)[-1].split("?")[0][:4] or "jpg"
        filename = hashlib.md5(url.encode()).hexdigest() + "." + ext
        cache_path = IMG_CACHE_DIR / filename
        if cache_path.exists():
            return send_from_directory(IMG_CACHE_DIR, filename)
        return ("", 404)

    referer = PROXY_REFERERS.get(host, f"https://{host}/")
    extra   = PROXY_EXTRA.get(host, {})
    try:
        r = requests.get(url, timeout=10, headers={
            "Referer": referer,
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
            "Accept": "image/webp,image/*,*/*;q=0.8",
            **extra,
        })
        ct = r.headers.get("Content-Type", "image/jpeg")
        return Response(r.content, content_type=ct)
    except Exception:
        return ("Fetch failed", 502)


@app.route("/img-cache/<path:filename>")
def serve_img_cache(filename):
    return send_from_directory(RESULTS_DIR / "img-cache", filename)


# ─── Static files ─────────────────────────────────────────────────────────────

@app.route("/")
def index():
    return send_from_directory(STATIC_DIR, "index.html")


@app.route("/<path:path>")
def static_files(path):
    return send_from_directory(STATIC_DIR, path)


# ─── Main ─────────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    RESULTS_DIR.mkdir(exist_ok=True)
    STATIC_DIR.mkdir(exist_ok=True)

    _load_subscriptions()
    # Load the most recent results file on startup so the page isn't empty
    _load_latest_results()
    total = len(_state["items"])
    ts = datetime.fromtimestamp(_state["last_updated"]).strftime("%Y-%m-%d %H:%M") if _state["last_updated"] else "none"
    print(f"  Loaded {total} items from last scan ({ts})")
    print(f"  Open → http://localhost:8765")
    threading.Thread(target=_auto_scrape_loop, daemon=True).start()
    threading.Thread(target=_market_worker, daemon=True).start()
    print(f"  Auto-scrape scheduler started (every {os.getenv('SCRAPE_INTERVAL_MIN', '30')} min)", flush=True)

    app.run(host="localhost", port=8765, debug=False, use_reloader=False)

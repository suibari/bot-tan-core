"""Single shared JSON search queue for all bot processes (stdlib only).

Web search goes to paid APIs on their free monthly allowance (Tavily first, then
Exa), answered in the SearXNG JSON shape the bots already parse. The Wikipedia
API is relayed as before. One upstream request at a time, spaced by `interval`
AFTER completion. Cache hits and coalesced requests do not consume a slot.

Why not SearXNG any more (2026-11-19): scraping Yahoo from the home line got the
IPv4 address poisoned (fake results / HTTP 500) in early November, and after the
move to IPv6 on 11-08 the whole /64 followed on 11-14. Free API allowances are
small, so each provider has a daily budget persisted to disk (see DailyBudget).

Issue #273 (2026-12): the shared allowance ran out on busy days and every caller
failed at once. Callers now get a priority tier (see Allocation): low-priority
sources give way first so live research and grounding keep a reserve. The default
mode only observes. Cached answers are kept per source TTL, the long-lived ones on
disk (DiskCache), and an expired answer is served instead of a budget 429.
"""

import hashlib
import json
import logging
import os
import hmac
import re
import sqlite3
import threading
import time
from collections import Counter, OrderedDict
from concurrent.futures import Future, TimeoutError
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from queue import Queue
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, urlencode, urlsplit
from urllib.request import Request, urlopen


@dataclass(frozen=True)
class Reply:
    status: int
    body: bytes
    content_type: str = "application/json"
    retry_after: int = 0
    # "budget" = our own daily allowance ran out. Unlike an upstream 429 it must not
    # pause the Wikipedia API, so the queue does not start the shared cooldown for it.
    scope: str = "upstream"


def error_reply(status, message, retry_after=0, scope="upstream"):
    return Reply(status, json.dumps({"error": message}).encode(), retry_after=retry_after, scope=scope)


def search_path(path):
    """Canonicalize transport encoding/order, but preserve query semantics."""
    parts = urlsplit(path)
    if parts.path != "/search":
        raise ValueError("Use GET /search?format=json&q=...")
    pairs = parse_qsl(parts.query, keep_blank_values=True, max_num_fields=20)
    params = dict(pairs)
    allowed = {"q", "format", "language", "categories", "safesearch", "engines", "pageno", "time_range"}
    if len(params) != len(pairs) or params.keys() - allowed:
        raise ValueError("Unknown or duplicate search parameter")
    if params.get("format") != "json" or not params.get("q", "").strip():
        raise ValueError("A nonempty q and format=json are required")
    if len(params["q"]) > 2000:
        raise ValueError("Query too long")
    params["q"] = params["q"].strip()
    # Accepted for compatibility with the SearXNG-era clients, but the APIs have no
    # categories, so they must not split the cache. engines= naming only API providers
    # ("exa,tavily") is the caller's preferred order and is kept; SearXNG engine names
    # ("yahoo,bing,...") are dropped.
    for name in ("categories", "safesearch", "pageno"):
        params.pop(name, None)
    order = [item.strip() for item in params.pop("engines", "").split(",") if item.strip()]
    if order and all(item in PROVIDERS for item in order):
        params["engines"] = ",".join(order)
    return "/search?" + urlencode(sorted(params.items()))


def request_path(path):
    parts = urlsplit(path)
    if parts.scheme or parts.netloc or parts.fragment:
        raise ValueError("Use a relative API path")
    if parts.path == "/search":
        return search_path(path)
    if not re.fullmatch(r"/wikipedia/[a-z]{2,3}(?:-[a-z]+)?", parts.path):
        raise ValueError("Unknown API path")
    pairs = parse_qsl(parts.query, keep_blank_values=True, max_num_fields=20)
    params = dict(pairs)
    allowed = {"action", "format", "list", "prop", "srsearch", "srlimit", "srnamespace",
               "cmtitle", "cmtype", "cmlimit", "explaintext", "exintro", "exsentences",
               "exlimit", "titles", "redirects", "formatversion"}
    if len(params) != len(pairs) or params.keys() - allowed or len(parts.query) > 12000:
        raise ValueError("Unknown, duplicate or oversized Wikipedia parameter")
    if params.get("action") != "query" or params.get("format") != "json":
        raise ValueError("Only Wikipedia action=query&format=json is supported")
    prop = params.get("prop")
    if prop in ("pageprops", "extracts|pageprops"):
        validate_wikipedia_title_query(params)
    else:
        if "formatversion" in params or params.get("list") not in (None, "search", "categorymembers") or prop not in (None, "extracts"):
            raise ValueError("Unsupported Wikipedia query")
        if not params.get("list") and not prop:
            raise ValueError("Wikipedia list or prop is required")
    return parts.path + "?" + urlencode(sorted(params.items()))


def validate_wikipedia_title_query(params):
    """Allow the read-only title batches used to verify fortune recommendations."""
    base = {"action", "format", "formatversion", "prop", "titles", "redirects"}
    extracts = {"explaintext", "exintro", "exlimit"} if params["prop"] == "extracts|pageprops" else set()
    titles = params.get("titles", "").split("|")
    if (params.keys() != base | extracts or params["formatversion"] != "2"
            or params["redirects"] != "1" or not all(title.strip() for title in titles)
            or len(titles) > (20 if extracts else 50)):
        raise ValueError("Unsupported Wikipedia title query")
    if extracts and (params["explaintext"] != "1" or params["exintro"] != "1"
                     or params["exlimit"] != str(len(titles))):
        raise ValueError("Unsupported Wikipedia extract query")


def retry_seconds(value):
    try:
        seconds = int(value)
    except (TypeError, ValueError):
        try:
            seconds = int(parsedate_to_datetime(value).timestamp() - time.time())
        except (TypeError, ValueError, OverflowError):
            seconds = 180
    return max(1, min(seconds, 3600))


JST = timezone(timedelta(hours=9))
DAY = 86400

# Values accepted in X-Search-Source; anything else is counted as "other".
SOURCES = frozenset({"grounding", "knowledge-card", "radio", "topic-song", "character", "probe", "calendar",
                     "calendar-wiki", "research-page", "live-research", "fortune", "emoji-explain"})

# How long a web search answer counts as fresh, judged by the source that asks
# (the cache key is shared, so a song lookup may reuse a grounding answer).
# Sources not listed use SEARCH_CACHE_TTL.
DEFAULT_SOURCE_TTLS = {"live-research": 6 * 3600, "grounding": DAY, "knowledge-card": 7 * DAY,
                       "topic-song": 7 * DAY, "character": 30 * DAY, "emoji-explain": 30 * DAY}
# When the allowance (or the source's allocation) is used up, an expired answer up
# to this old is served instead of a 429. Live research is about current topics.
DEFAULT_STALE_MAX = 30 * DAY
DEFAULT_STALE_LIMITS = {"live-research": DAY}
# Only these sources' answers are written to disk. Grounding and live research
# queries are built from user posts, so they stay in memory (owner decision, #273).
# Emoji explanation queries come from public custom emoji names (nagi_client #480), so they may persist.
PERSISTED_SOURCES = frozenset({"knowledge-card", "topic-song", "character", "emoji-explain"})


class Allocation:
    """Daily web search allocation by caller priority (issue #273).

    high sources may always use the allowance; mid sources stop when what is left
    reaches reserve.high; low sources stop at reserve.high + reserve.mid. caps are
    per-source daily ceilings counted in billed searches. Unknown sources are mid.

    mode "observe" (default) only logs and counts what would have been refused;
    "enforce" refuses with a budget-scoped 429; "off" disables the check.
    """

    MODES = ("observe", "enforce", "off")
    TIERS = ("high", "mid", "low")
    DEFAULTS = {
        "tiers": {"live-research": "high", "grounding": "high", "character": "high",
                  "knowledge-card": "mid", "topic-song": "low", "probe": "low", "emoji-explain": "low"},
        "reserve": {"high": 30, "mid": 15},
        "caps": {"topic-song": 20, "probe": 5, "emoji-explain": 20},
    }

    def __init__(self, tiers=None, reserve=None, caps=None, mode="observe"):
        if mode not in self.MODES:
            raise ValueError(f"Unknown allocation mode: {mode}")
        self.mode = mode
        self.tiers = dict(self.DEFAULTS["tiers"] if tiers is None else tiers)
        self.reserve = dict(self.DEFAULTS["reserve"] if reserve is None else reserve)
        self.caps = dict(self.DEFAULTS["caps"] if caps is None else caps)

    @classmethod
    def from_env(cls, env):
        """Never raises: a broken setting must not stop search (fail open)."""
        mode = env.get("SEARCH_ALLOCATION_MODE", "").strip().lower() or "observe"
        if mode not in cls.MODES:
            logging.warning("Unknown SEARCH_ALLOCATION_MODE; allocation only observes")
            mode = "observe"
        try:
            return cls(**cls.parse(env.get("SEARCH_ALLOCATION", "")), mode=mode)
        except (ValueError, TypeError) as error:
            logging.warning("Invalid SEARCH_ALLOCATION (%s); allocation disabled", error)
            return cls(mode="off")

    @classmethod
    def parse(cls, raw):
        """Merge a JSON override onto DEFAULTS. A null cap removes that cap."""
        merged = {key: dict(value) for key, value in cls.DEFAULTS.items()}
        if not raw.strip():
            return merged
        override = json.loads(raw)
        if not isinstance(override, dict) or override.keys() - merged.keys():
            raise ValueError("expected an object with tiers, reserve and/or caps")
        for key, values in override.items():
            if not isinstance(values, dict):
                raise ValueError(f"{key} must be an object")
            for name, value in values.items():
                if key == "tiers" and value not in cls.TIERS:
                    raise ValueError(f"tier of {name} must be high, mid or low")
                if key == "reserve" and name not in ("high", "mid"):
                    raise ValueError("reserve takes high and mid")
                if key == "caps" and value is None:
                    merged["caps"].pop(name, None)
                    continue
                if key != "tiers" and (type(value) is not int or value < 0):
                    raise ValueError(f"{key}.{name} must be a nonnegative integer")
                merged[key][name] = value
        return merged

    def tier(self, source):
        return self.tiers.get(source, "mid")

    def decide(self, source, remaining, used_by_source):
        """Reason this search would be refused ("source_cap" / "reserve"), or None."""
        if self.mode == "off":
            return None
        cap = self.caps.get(source)
        if cap is not None and used_by_source >= cap:
            return "source_cap"
        tier, high = self.tier(source), self.reserve.get("high", 0)
        if tier == "mid" and remaining <= high:
            return "reserve"
        if tier == "low" and remaining <= high + self.reserve.get("mid", 0):
            return "reserve"
        return None

    def snapshot(self):
        return {"mode": self.mode, "tiers": dict(self.tiers), "reserve": dict(self.reserve), "caps": dict(self.caps)}


class DiskCache:
    """Search answers that survive a restart (SQLite in /data). Keys are hashed paths.

    Callers hold SearchQueue.lock, so the connection is never used concurrently.
    """

    def __init__(self, path, max_entries=2000, max_bytes=32 * 1024 * 1024):
        self.max_entries = max_entries
        self.max_bytes = max_bytes
        self.conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None, timeout=2)
        self.conn.execute("CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, "
                          "stored_at REAL NOT NULL, body BLOB NOT NULL)")
        self.conn.execute("CREATE INDEX IF NOT EXISTS entries_stored_at ON entries (stored_at)")

    @staticmethod
    def key(path):
        return hashlib.sha256(path.encode()).hexdigest()

    def get(self, path):
        row = self.conn.execute("SELECT stored_at, body FROM entries WHERE key = ?", (self.key(path),)).fetchone()
        return (row[0], bytes(row[1])) if row else None

    def put(self, path, stored_at, body, max_age):
        self.conn.execute("INSERT OR REPLACE INTO entries (key, stored_at, body) VALUES (?, ?, ?)",
                          (self.key(path), stored_at, body))
        self.conn.execute("DELETE FROM entries WHERE stored_at < ?", (stored_at - max_age,))
        self.conn.execute("DELETE FROM entries WHERE key IN (SELECT key FROM entries "
                          "ORDER BY stored_at DESC LIMIT -1 OFFSET ?)", (self.max_entries,))
        while (self.conn.execute("SELECT COALESCE(SUM(LENGTH(body)), 0) FROM entries").fetchone()[0]
               > self.max_bytes):
            self.conn.execute("DELETE FROM entries WHERE key IN (SELECT key FROM entries "
                              "ORDER BY stored_at LIMIT 10)")

    def count(self):
        return self.conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0]

    def close(self):
        self.conn.close()


def open_disk_cache(path):
    if not path:
        return None
    try:
        return DiskCache(path)
    except (sqlite3.Error, OSError) as error:
        logging.warning("Search disk cache unavailable, memory only: %s", type(error).__name__)
        return None


def seconds_map(env, name, defaults):
    """{source: seconds} from a JSON env override merged onto defaults; broken -> defaults."""
    raw = env.get(name, "").strip()
    if not raw:
        return dict(defaults)
    try:
        override = json.loads(raw)
        if not isinstance(override, dict) or not all(
                isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0
                for value in override.values()):
            raise ValueError("expected {source: seconds}")
    except ValueError as error:
        logging.warning("Invalid %s (%s); using defaults", name, error)
        return dict(defaults)
    return {**defaults, **{str(key): float(value) for key, value in override.items()}}


class DailyBudget:
    """Per-provider daily allowance, persisted so a restart does not hand out a fresh one.

    Limits come from the free monthly allowance divided by 31 (Tavily 1,000 credits ->
    32/day, Exa $10 at $0.004 per lite search incl. snippets -> 80/day). The day turns
    over at midnight JST. A provider that answers "quota exceeded" is closed for the day.
    """

    def __init__(self, limits, path=None, now=lambda: datetime.now(JST)):
        self.limits = dict(limits)
        self.path = path
        self.now = now
        self.lock = threading.Lock()
        self.day = self._today()
        self.used = Counter()
        # Billed searches per caller (X-Search-Source), for observation and allocation caps.
        self.by_source = Counter()
        if path:
            try:
                with open(path, encoding="utf-8") as file:
                    saved = json.load(file)
                if saved.get("day") == self.day:
                    self.used.update({str(k): int(v) for k, v in saved.get("used", {}).items()})
                    self.by_source.update({str(k): int(v) for k, v in saved.get("by_source", {}).items()})
            except (OSError, ValueError, TypeError, AttributeError):
                pass  # Missing or broken file: start the day empty.

    def _today(self):
        return self.now().strftime("%Y-%m-%d")

    def _roll(self):
        today = self._today()
        if today != self.day:
            self.day, self.used, self.by_source = today, Counter(), Counter()

    def _save(self):
        if not self.path:
            return
        tmp = self.path + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as file:
                json.dump({"day": self.day, "used": dict(self.used), "by_source": dict(self.by_source)}, file)
            os.replace(tmp, self.path)
        except OSError as error:
            logging.warning("Could not persist search budget: %s", type(error).__name__)

    def available(self):
        with self.lock:
            self._roll()
            return any(self.used[name] < limit for name, limit in self.limits.items())

    def remaining(self):
        """Searches left today across all providers."""
        with self.lock:
            self._roll()
            return sum(max(0, limit - self.used[name]) for name, limit in self.limits.items())

    def note_use(self, source):
        """Attribute one billed search to the caller that asked for it."""
        with self.lock:
            self._roll()
            self.by_source[source] += 1
            self._save()

    def source_used(self, source):
        with self.lock:
            self._roll()
            return self.by_source[source]

    def take(self, name):
        with self.lock:
            self._roll()
            if self.used[name] >= self.limits.get(name, 0):
                return False
            self.used[name] += 1
            self._save()
            return True

    def refund(self, name):
        """Give back a slot for a request the provider did not bill (network error, 5xx)."""
        with self.lock:
            if self.used[name] > 0:
                self.used[name] -= 1
                self._save()

    def close_for_today(self, name):
        with self.lock:
            self.used[name] = max(self.used[name], self.limits.get(name, 0))
            self._save()

    def seconds_until_reset(self):
        now = self.now()
        tomorrow = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        return max(1, int((tomorrow - now).total_seconds()))

    def snapshot(self):
        with self.lock:
            self._roll()
            return {"day": self.day, "used": dict(self.used), "limits": dict(self.limits),
                    "by_source": dict(self.by_source)}


class ProviderError(Exception):
    def __init__(self, message, *, quota=False):
        super().__init__(message)
        self.quota = quota


# HTTP statuses that mean "this key cannot search any more today" (auth or allowance).
# Tavily uses 432/433 for plan/pay-as-you-go limits; Exa uses 402 when credits run out.
QUOTA_STATUSES = {401, 402, 403, 432, 433}


def post_json(url, headers, body, timeout=12):
    request = Request(url, data=json.dumps(body).encode(), method="POST", headers={
        "Content-Type": "application/json", "Accept": "application/json", **headers})
    try:
        response = urlopen(request, timeout=timeout)
    except HTTPError as error:
        raise ProviderError(f"HTTP {error.code}", quota=error.code in QUOTA_STATUSES) from None
    with response:
        data = response.read(4 * 1024 * 1024 + 1)
    if len(data) > 4 * 1024 * 1024:
        raise ProviderError("response too large")
    return json.loads(data)


def tavily_search(key, query, language):
    body = {"query": query, "search_depth": "basic", "max_results": 10}
    if language == "ja":
        body["country"] = "japan"
    data = post_json("https://api.tavily.com/search", {"Authorization": "Bearer " + key}, body)
    return [{"title": item.get("title") or "", "url": item.get("url") or "",
             "content": item.get("content") or "", "engine": "tavily"}
            for item in data.get("results") or [] if isinstance(item, dict)]


def exa_search(key, query, language):
    # "lite" is the cheapest type; snippets (contents.text) are included in its price
    # (measured costDollars 0.004 for 10 results with text, 2026-11-19).
    data = post_json("https://api.exa.ai/search", {"x-api-key": key}, {
        "query": query, "type": "lite", "numResults": 10,
        "contents": {"text": {"maxCharacters": 400}}})
    return [{"title": item.get("title") or "", "url": item.get("url") or "",
             "content": item.get("text") or "", "engine": "exa",
             **({"publishedDate": item["publishedDate"]} if item.get("publishedDate") else {})}
            for item in data.get("results") or [] if isinstance(item, dict)]


PROVIDERS = {"tavily": tavily_search, "exa": exa_search}


def api_search(path, providers, budget):
    """Answer GET /search from the first provider that has allowance left.

    providers: list of (name, search_fn, key). Returns a SearXNG-shaped JSON Reply.
    """
    params = dict(parse_qsl(urlsplit(path).query, keep_blank_values=True))
    query, language = params["q"], params.get("language", "ja")
    # Caller's preferred order first (live research asks for the fast one), then the rest.
    preferred = [item for item in params.get("engines", "").split(",") if item]
    providers = sorted(providers, key=lambda entry: preferred.index(entry[0]) if entry[0] in preferred else len(preferred))
    tried = []
    for name, search, key in providers:
        if not budget.take(name):
            continue
        try:
            results = search(key, query, language)
        except ProviderError as error:
            if error.quota:
                budget.close_for_today(name)
            else:
                budget.refund(name)
            tried.append(f"{name}: {error}")
            continue
        except (URLError, OSError, ValueError) as error:
            budget.refund(name)
            tried.append(f"{name}: {type(error).__name__}")
            continue
        body = {"query": query, "results": [item for item in results if item["url"] and item["title"]],
                "infoboxes": [], "unresponsive_engines": [], "provider": name}
        return Reply(200, json.dumps(body, ensure_ascii=False).encode())
    if not tried:
        return error_reply(429, "Daily web search budget exhausted",
                           min(budget.seconds_until_reset(), 3600), scope="budget")
    logging.warning("All search providers failed: %s", "; ".join(tried))
    return error_reply(502, "Search providers unavailable")


def log_event(name, fields):
    # No query text: grounding and live research queries contain user material.
    logging.info("%s %s", name, json.dumps(fields, ensure_ascii=False))


def header_label(value, limit=40):
    """Printable, bounded copy of a client-supplied header for the logs."""
    if not value:
        return "(none)"
    return re.sub(r"[^A-Za-z0-9._/ -]", "?", value)[:limit]


class SearchQueue:
    def __init__(self, fetch, *, interval=1.0, capacity=8, queue_timeout=10.0,
                 cache_ttl=300.0, cache_size=256, cooldown=180.0,
                 wiki_cache_ttl=21600.0, cache_bytes=16 * 1024 * 1024, budget=None,
                 source_ttls=None, stale_max=DEFAULT_STALE_MAX, stale_limits=None,
                 allocation=None, disk=None, persisted_sources=PERSISTED_SOURCES, clock=time.time):
        self.fetch = fetch
        self.interval = interval
        self.capacity = capacity
        self.queue_timeout = queue_timeout
        self.cache_ttl = cache_ttl
        self.budget = budget
        self.cache_size = cache_size
        self.wiki_cache_ttl = wiki_cache_ttl
        self.cache_bytes = cache_bytes
        self.source_ttls = dict(DEFAULT_SOURCE_TTLS if source_ttls is None else source_ttls)
        self.stale_max = stale_max
        self.stale_limits = dict(DEFAULT_STALE_LIMITS if stale_limits is None else stale_limits)
        # Search entries are kept (memory and disk) as long as any source may still use them.
        self.keep_for = max([stale_max, cache_ttl, *self.source_ttls.values(), *self.stale_limits.values()])
        self.allocation = allocation
        self.disk = disk
        self.persisted_sources = frozenset(persisted_sources)
        self.clock = clock
        self.cooldown = cooldown
        self.blocked_until = 0.0
        self.lock = threading.Lock()
        self.jobs = Queue()
        self.pending = {}
        # path -> (stored_at wall-clock seconds, Reply)
        self.cache = OrderedDict()
        self.counts = Counter()
        self.sources = {}
        self.last_search = None
        self.worker = threading.Thread(target=self._run, daemon=True)
        self.worker.start()

    def _ttl(self, path, source):
        if not path.startswith("/search?"):
            return self.wiki_cache_ttl
        return self.source_ttls.get(source, self.cache_ttl)

    def _stale_limit(self, source):
        return self.stale_limits.get(source, self.stale_max)

    def _disk_failed(self, error):
        logging.warning("Search disk cache failed, memory only from now: %s", type(error).__name__)
        try:
            self.disk.close()
        except sqlite3.Error:
            pass
        self.disk = None

    def _remember(self, path, entry):
        self.cache[path] = entry
        self.cache.move_to_end(path)
        while (len(self.cache) > self.cache_size or
               sum(len(item[1].body) for item in self.cache.values()) > self.cache_bytes):
            self.cache.popitem(last=False)

    def _lookup(self, path, now):
        """Cached (stored_at, Reply) that is still worth keeping, from memory then disk. Lock held."""
        entry = self.cache.get(path)
        search = path.startswith("/search?")
        if entry is None and search and self.disk:
            try:
                row = self.disk.get(path)
            except sqlite3.Error as error:
                self._disk_failed(error)
                row = None
            if row:
                entry = (row[0], Reply(200, row[1]))
                self._remember(path, entry)
                self.counts["disk_loads"] += 1
        if entry is None:
            return None
        if now - entry[0] >= (self.keep_for if search else self.wiki_cache_ttl):
            self.cache.pop(path, None)
            return None
        return entry

    def submit(self, path, source="other", client=None, user_agent=None):
        # Source picks TTL and allocation tier, but never splits the cache key.
        if source not in SOURCES:
            # Observation only, to find who sends unknown or missing sources (#273).
            log_event("search_unknown_source", {
                "header": header_label(source if source != "other" else None),
                "kind": "search" if path.startswith("/search?") else "wikipedia",
                "client": header_label(client), "user_agent": header_label(user_agent, 60)})
            source = "other"
        with self.lock:
            self.counts["requests"] += 1
            counts = self.sources.setdefault(source, Counter())
            counts["requests"] += 1
            now = self.clock()
            cached = self._lookup(path, now)
            if cached and now - cached[0] < self._ttl(path, source):
                self.cache.move_to_end(path)
                self.counts["cache_hits"] += 1
                counts["cache_hits"] += 1
                future = Future()
                future.set_result(cached[1])
                return future, "hit"
            if path in self.pending:
                self.counts["coalesced"] += 1
                counts["coalesced"] += 1
                return self.pending[path], "shared"
            future = Future()
            refusal = self._refusal(path, source, counts)
            if refusal:
                reason, detail = refusal
                stale = cached if cached and now - cached[0] < self._stale_limit(source) else None
                log_event("search_rejected", {"source": source, "reason": reason, **detail,
                                              "served": "stale" if stale else "429",
                                              "day": datetime.now(JST).strftime("%Y-%m-%d")})
                if stale:
                    # An old answer beats none; it costs no allowance.
                    self.counts["stale_hits"] += 1
                    counts["stale_hits"] += 1
                    future.set_result(stale[1])
                    return future, "stale"
                key = "budget_rejected" if reason == "budget" else "allocation_rejected"
                self.counts[key] += 1
                counts[key] += 1
                future.set_result(error_reply(429, "Daily web search budget exhausted" if reason == "budget"
                                              else f"Daily web search allocation for {source} exhausted",
                                              min(self.budget.seconds_until_reset(), 3600), scope="budget"))
                return future, reason
            if self.blocked_until > time.monotonic():
                self.counts["cooldown_rejected"] += 1
                future.set_result(error_reply(429, "Upstream cooldown", max(1, int(self.blocked_until - time.monotonic()) + 1)))
                return future, "cooldown"
            if len(self.pending) >= self.capacity:
                self.counts["rejected"] += 1
                future.set_result(error_reply(503, "Search queue full"))
                return future, "rejected"
            self.pending[path] = future
            self.jobs.put((path, source, time.monotonic() + self.queue_timeout, future))
            return future, "miss"

    def _refusal(self, path, source, counts):
        """(reason, log fields) when a web search must not spend allowance now. Lock held."""
        if not (self.budget and path.startswith("/search?")):
            return None
        # Out of allowance: answer now instead of queueing. Cache hits above still work.
        if not self.budget.available():
            return "budget", {}
        if not self.allocation:
            return None
        remaining, used = self.budget.remaining(), self.budget.source_used(source)
        why = self.allocation.decide(source, remaining, used)
        if not why:
            return None
        detail = {"tier": self.allocation.tier(source), "why": why, "remaining": remaining, "source_used": used}
        if self.allocation.mode == "enforce":
            return "allocation", detail
        # observe: count and log what enforce would have refused, then let it through.
        self.counts["allocation_observed"] += 1
        counts["allocation_observed"] += 1
        log_event("search_allocation", {"source": source, "would_reject": True, "mode": self.allocation.mode,
                                        **detail, "day": datetime.now(JST).strftime("%Y-%m-%d")})
        return None

    def snapshot(self):
        with self.lock:
            disk_entries = None
            if self.disk:
                try:
                    disk_entries = self.disk.count()
                except sqlite3.Error as error:
                    self._disk_failed(error)
            return {**self.counts, "pending": len(self.pending), "cache_entries": len(self.cache),
                    "disk_cache_entries": disk_entries,
                    "sources": {k: dict(v) for k, v in self.sources.items()},
                    "last_search": self.last_search,
                    "cooldown_seconds": max(0, round(self.blocked_until - time.monotonic())),
                    **({"allocation": self.allocation.snapshot()} if self.allocation else {}),
                    **({"budget": self.budget.snapshot()} if self.budget else {})}

    def _run(self):
        next_start = 0.0
        while True:
            job = self.jobs.get()
            if job is None:
                return
            path, source, deadline, future = job
            remaining = min(max(next_start, self.blocked_until), deadline) - time.monotonic()
            if remaining > 0:
                time.sleep(remaining)
            if time.monotonic() >= deadline:
                reply = error_reply(503, "Search queue wait expired")
                with self.lock:
                    self.counts["expired"] += 1
                    self.pending.pop(path)
                    future.set_result(reply)
                continue  # Never send stale queued work to the engines.
            started = time.monotonic()
            cacheable = False
            summary = {}
            limited = False
            try:
                reply = self.fetch(path)
                if reply.status == 200:
                    body = json.loads(reply.body)
                    if not isinstance(body, dict):
                        raise ValueError("Invalid search JSON")
                    if path.startswith("/search?"):
                        if not isinstance(body.get("results"), list):
                            raise ValueError("Invalid search results")
                        summary = {"results": len(body["results"]), "provider": body.get("provider")}
                        cacheable = True
                    elif "error" in body:
                        code = str(body["error"].get("code", "unknown"))
                        limited = code in ("ratelimited", "maxlag")
                        reply = error_reply(429 if limited else 502, "Wikipedia API error: " + code)
                    elif "query" not in body:
                        raise ValueError("Invalid Wikipedia JSON")
                    else:
                        cacheable = True
            except Exception as error:
                # No URLs/query text in logs: grounding may contain user material.
                logging.warning("Search upstream request failed: %s", type(error).__name__)
                reply = error_reply(502, "Search upstream unavailable or invalid JSON")
            # Completion spacing also prevents delayed engine starts overlapping.
            next_start = time.monotonic() + self.interval
            summary.update(status=reply.status, source=source,
                           elapsed_ms=round((time.monotonic() - started) * 1000),
                           query_id=hashlib.sha256(path.encode()).hexdigest()[:12],
                           day=datetime.now(JST).strftime("%Y-%m-%d"))
            # A provider answered, so one search of the allowance went to this source.
            if self.budget and summary.get("provider"):
                self.budget.note_use(source)
            with self.lock:
                if (reply.status == 429 and reply.scope == "upstream") or limited:
                    self.blocked_until = time.monotonic() + (reply.retry_after or self.cooldown)
                self.counts["upstream"] += 1
                self.sources[source]["upstream"] += 1
                if reply.status != 200:
                    self.counts["errors"] += 1
                self.last_search = summary
                if cacheable:
                    stored_at = self.clock()
                    self._remember(path, (stored_at, reply))
                    if self.disk and path.startswith("/search?") and source in self.persisted_sources:
                        try:
                            self.disk.put(path, stored_at, reply.body, self.keep_for)
                        except sqlite3.Error as error:
                            self._disk_failed(error)
                self.pending.pop(path)
                future.set_result(reply)
            log_event("search", summary)

    def close(self):
        self.jobs.put(None)
        self.worker.join(timeout=30)


def wikipedia_fetch(path):
    parts = urlsplit(path)
    if not parts.path.startswith("/wikipedia/"):
        raise ValueError("Not a Wikipedia path")
    language = parts.path.removeprefix("/wikipedia/")
    url = f"https://{language}.wikipedia.org/w/api.php?{parts.query}&maxlag=5"
    request = Request(url, headers={"Accept": "application/json",
        "User-Agent": "bot-tan-search-gateway/1.0 (https://github.com/suibari/bsky-affirmative-bot)"})
    try:
        response = urlopen(request, timeout=15)
    except HTTPError as error:
        response = error
    with response:
        body = response.read(4 * 1024 * 1024 + 1)
        if len(body) > 4 * 1024 * 1024:
            raise ValueError("Search response too large")
        return Reply(response.status, body, response.headers.get("Content-Type", "application/json"),
                     retry_seconds(response.headers.get("Retry-After")) if response.status == 429 else 0)


class GatewayServer(ThreadingHTTPServer):
    # Cap waiting HTTP handlers too, including callers sharing an in-flight job.
    daemon_threads = True

    def __init__(self, address, searches, fetch, api_key):
        self.searches = searches
        self.fetch = fetch
        self.api_key = api_key
        self.slots = threading.BoundedSemaphore(32)
        super().__init__(address, Handler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            try:
                request.settimeout(1)
                request.sendall(b"HTTP/1.0 503 Service Unavailable\r\nContent-Length: 0\r\nRetry-After: 1\r\n\r\n")
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            request.settimeout(5)
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass  # Default access logs would contain private query strings.

    def do_GET(self):
        cache = "none"
        try:
            authorized = hmac.compare_digest(self.headers.get("Authorization", "").encode(), ("Bearer " + self.server.api_key).encode())
            if self.path != "/healthz" and not authorized:
                reply = error_reply(401, "API key required")
            elif self.path == "/healthz":
                # Liveness of the gateway itself. Spending allowance on a health probe is
                # pointless, and the APIs do not poison results the way scraping did.
                reply = Reply(200, b'{"status": "ok"}')
            elif self.path == "/stats":
                reply = Reply(200, json.dumps(self.server.searches.snapshot()).encode())
            else:
                path = request_path(self.path)
                future, cache = self.server.searches.submit(
                    path, self.headers.get("X-Search-Source", "other"),
                    client=self.client_address[0], user_agent=self.headers.get("User-Agent"))
                # Queue expiry (10s) + upstream deadline (15s); client uses 30s.
                reply = future.result(timeout=26)
        except ValueError as error:
            reply = error_reply(400, str(error))
        except TimeoutError:
            reply = error_reply(504, "Search deadline exceeded")
        except (URLError, OSError):
            reply = error_reply(502, "Search upstream unavailable")
        try:
            self.send_response(reply.status)
            self.send_header("Content-Type", reply.content_type)
            self.send_header("Content-Length", str(len(reply.body)))
            self.send_header("X-Search-Cache", cache)
            if reply.status == 503:
                self.send_header("Retry-After", "1")
            elif reply.status == 429:
                self.send_header("Retry-After", str(reply.retry_after or 180))
            self.end_headers()
            self.wfile.write(reply.body)
        except (BrokenPipeError, ConnectionResetError):
            pass


def configured_providers(env):
    """Providers in WEB_SEARCH_PROVIDERS order that have an API key, with daily limits."""
    providers, limits = [], {}
    defaults = {"tavily": 32, "exa": 80}
    for name in [item.strip() for item in env.get("WEB_SEARCH_PROVIDERS", "tavily,exa").split(",") if item.strip()]:
        if name not in PROVIDERS:
            raise ValueError(f"Unknown search provider: {name}")
        key = env.get(f"{name.upper()}_API_KEY", "").strip()
        if not key:
            logging.warning("Search provider %s has no API key; skipped", name)
            continue
        providers.append((name, PROVIDERS[name], key))
        limits[name] = int(env.get(f"{name.upper()}_DAILY_LIMIT", defaults[name]))
    if not providers:
        raise ValueError("No web search provider has an API key")
    return providers, limits


def make_fetch(providers, budget):
    return lambda path: api_search(path, providers, budget) if path.startswith("/search?") else wikipedia_fetch(path)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    api_key = os.environ["SEARCH_GATEWAY_API_KEY"]
    if len(api_key) < 32:
        raise ValueError("SEARCH_GATEWAY_API_KEY must contain at least 32 characters")
    providers, limits = configured_providers(os.environ)
    budget = DailyBudget(limits, os.environ.get("SEARCH_BUDGET_FILE") or None)
    fetch = make_fetch(providers, budget)
    allocation = Allocation.from_env(os.environ)
    try:
        stale_max = float(os.environ.get("SEARCH_STALE_MAX", DEFAULT_STALE_MAX))
    except ValueError:
        logging.warning("Invalid SEARCH_STALE_MAX; using the default")
        stale_max = DEFAULT_STALE_MAX
    # Spacing was 1 s to keep scraping polite; the APIs and Wikipedia do not need that,
    # and live research has a 5 s deadline for Wikipedia + web together.
    searches = SearchQueue(fetch, budget=budget, allocation=allocation,
                           disk=open_disk_cache(os.environ.get("SEARCH_CACHE_DB") or None),
                           cache_size=512,
                           source_ttls=seconds_map(os.environ, "SEARCH_CACHE_TTLS", DEFAULT_SOURCE_TTLS),
                           stale_max=stale_max,
                           stale_limits=seconds_map(os.environ, "SEARCH_STALE_LIMITS", DEFAULT_STALE_LIMITS),
                           interval=float(os.environ.get("SEARCH_GATEWAY_INTERVAL", "0.3")),
                           # Paid lookups: keep answers longer than the scraping-era 5 minutes.
                           cache_ttl=float(os.environ.get("SEARCH_CACHE_TTL", "21600")))
    logging.info("search providers=%s limits=%s allocation=%s disk_cache=%s",
                 [name for name, _, _ in providers], limits, allocation.mode, bool(searches.disk))
    GatewayServer(("0.0.0.0", 8080), searches, fetch, api_key).serve_forever()

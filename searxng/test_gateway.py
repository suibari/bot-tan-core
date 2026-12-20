import json
import os
import tempfile
from datetime import datetime
import threading
import time
import subprocess
import sys
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from gateway import (DAY, JST, Allocation, DailyBudget, DiskCache, GatewayServer, ProviderError, Reply,
                     SearchQueue, api_search, configured_providers, open_disk_cache, request_path,
                     retry_seconds, seconds_map, wikipedia_fetch)


SEARCH = "/search?format=json&q=test"
WIKI = "/wikipedia/ja?action=query&format=json&prop=extracts&titles=test"


def result(path):
    body = {"query": {"pages": {}}} if path.startswith("/wikipedia/") else {"results": [], "infoboxes": []}
    return Reply(200, json.dumps(body).encode())


class GatewayTests(unittest.TestCase):
    def queue(self, fetch=result, **kwargs):
        queue = SearchQueue(fetch, **kwargs)
        self.addCleanup(queue.close)
        return queue

    def test_shared_search_and_wikipedia_spacing_through_http(self):
        calls = []

        def fetch(path):
            calls.append((path, time.monotonic()))
            return result(path)

        queue = self.queue(fetch)  # Test real production 1-second interval.
        server = GatewayServer(("127.0.0.1", 0), queue, fetch, "test-key")
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}"

        def get(path):
            with urlopen(Request(base + path, headers={"Authorization": "Bearer test-key"}), timeout=5) as response:
                return response.status

        # Independent client processes must share the same interval too.
        script = "from urllib.request import Request,urlopen; import sys; print(urlopen(Request(sys.argv[1], headers={'Authorization':'Bearer test-key'}), timeout=5).status)"
        clients = [subprocess.Popen([sys.executable, "-c", script, base + path], stdout=subprocess.PIPE)
                   for path in [SEARCH, WIKI, SEARCH + "2"]]
        for client in clients:
            stdout, _ = client.communicate(timeout=6)
            self.assertEqual(client.returncode, 0)
            self.assertEqual(stdout.strip(), b"200")
        self.assertEqual(len(calls), 3)
        for before, after in zip(calls, calls[1:]):
            self.assertGreaterEqual(after[1] - before[1], 1.0)
        self.assertEqual(get("/stats"), 200)
        with self.assertRaises(HTTPError) as error:
            urlopen(base + SEARCH, timeout=5)
        self.assertEqual(error.exception.code, 401)
        self.assertEqual(len(calls), 3)

    def test_coalesces_between_sources_and_caches(self):
        entered, release = threading.Event(), threading.Event()
        calls = []

        def fetch(path):
            calls.append(path)
            entered.set()
            release.wait(2)
            return result(path)

        queue = self.queue(fetch, interval=0)
        first, state = queue.submit(SEARCH, "radio")
        self.assertEqual(state, "miss")
        self.assertTrue(entered.wait(1))
        shared, state = queue.submit(SEARCH, "calendar")
        self.assertEqual(state, "shared")
        self.assertIs(shared, first)
        release.set()
        self.assertEqual(first.result(2).status, 200)
        cached, state = queue.submit(SEARCH, "calendar")
        self.assertEqual(state, "hit")
        self.assertEqual(cached.result(), first.result())
        self.assertEqual(calls, [SEARCH])
        self.assertEqual(queue.snapshot()["coalesced"], 1)
        self.assertEqual(queue.snapshot()["sources"]["calendar"]["cache_hits"], 1)

    def test_expired_jobs_are_never_sent(self):
        calls = []
        queue = self.queue(lambda p: (calls.append(p), result(p))[1], interval=.1, queue_timeout=.03)
        self.assertEqual(queue.submit(SEARCH)[0].result(1).status, 200)
        expired = queue.submit(WIKI)[0].result(1)
        self.assertEqual(expired.status, 503)
        self.assertEqual(calls, [SEARCH])

    def test_capacity_is_bounded_but_duplicates_share_slot(self):
        release = threading.Event()
        queue = self.queue(lambda p: (release.wait(1), result(p))[1], interval=0, capacity=1)
        first = queue.submit(SEARCH)[0]
        self.assertIs(queue.submit(SEARCH)[0], first)
        self.assertEqual(queue.submit(WIKI)[0].result().status, 503)
        release.set()
        self.assertEqual(first.result(2).status, 200)

    def test_cache_expiry_eviction_and_language_separation(self):
        calls = []
        queue = self.queue(lambda p: (calls.append(p), result(p))[1], interval=0, cache_ttl=.03, cache_size=1)
        queue.submit(SEARCH)[0].result(1)
        queue.submit(SEARCH + "&language=en")[0].result(1)
        queue.submit(SEARCH)[0].result(1)
        self.assertEqual(len(calls), 3)
        time.sleep(.04)
        queue.submit(SEARCH)[0].result(1)
        self.assertEqual(len(calls), 4)
        self.assertEqual(queue.snapshot()["cache_entries"], 1)

    def test_invalid_json_and_http_failures_do_not_poison_worker_or_cache(self):
        for reply in [Reply(200, b"<html>"), Reply(200, b"{}"), Reply(503, b"unavailable")]:
            with self.subTest(reply=reply):
                replies = iter([reply, result(SEARCH)])
                queue = self.queue(lambda p: next(replies), interval=0)
                self.assertGreaterEqual(queue.submit(SEARCH)[0].result(1).status, 500)
                self.assertEqual(queue.submit(SEARCH)[0].result(1).status, 200)

    def test_429_cooldown_is_shared_by_search_and_wikipedia(self):
        calls = []
        queue = self.queue(lambda p: (calls.append(p), Reply(429, b"{}", retry_after=1))[1], interval=0)
        self.assertEqual(queue.submit(WIKI)[0].result(1).status, 429)
        blocked = queue.submit(SEARCH)[0].result(1)
        self.assertEqual(blocked.status, 429)
        self.assertGreaterEqual(blocked.retry_after, 1)
        self.assertEqual(calls, [WIKI])

    def test_wiki_maxlag_triggers_shared_cooldown(self):
        queue = self.queue(lambda p: Reply(200, json.dumps({"error": {"code": "maxlag"}}).encode()), interval=0)
        queue.submit(WIKI)[0].result(1)
        self.assertEqual(queue.submit(SEARCH + "2")[0].result(1).status, 429)
        self.assertGreater(queue.snapshot()["cooldown_seconds"], 170)

    def test_budget_exhaustion_does_not_pause_wikipedia(self):
        budget = DailyBudget({"tavily": 0})
        calls = []
        queue = self.queue(lambda p: (calls.append(p), result(p))[1], interval=0, budget=budget)
        blocked = queue.submit(SEARCH)[0].result(1)
        self.assertEqual(blocked.status, 429)
        self.assertEqual(blocked.scope, "budget")
        self.assertEqual(queue.submit(WIKI)[0].result(1).status, 200)
        self.assertEqual(calls, [WIKI], "nothing sent for the search")
        self.assertEqual(queue.snapshot()["cooldown_seconds"], 0)

    def test_budget_reply_from_fetch_does_not_start_shared_cooldown(self):
        # Race: available() said yes but the last slot went elsewhere before fetch.
        def fetch(path):
            if path.startswith("/search?"):
                return Reply(429, b"{}", retry_after=3600, scope="budget")
            return result(path)
        queue = self.queue(fetch, interval=0)
        self.assertEqual(queue.submit(SEARCH)[0].result(1).status, 429)
        self.assertEqual(queue.submit(WIKI)[0].result(1).status, 200)

    def test_request_validation_and_canonicalization(self):
        self.assertEqual(request_path("/search?q=%20test%20&format=json"), SEARCH)
        # SearXNG-era parameters must not split the cache.
        self.assertEqual(request_path(SEARCH + "&engines=yahoo&categories=general&safesearch=1"), SEARCH)
        # Provider names are a preferred order and stay in the key.
        self.assertEqual(request_path(SEARCH + "&engines=exa,tavily"), "/search?engines=exa%2Ctavily&format=json&q=test")
        for path in ["https://evil.test/search?format=json&q=x", "/?q=x", "/search?format=html&q=x",
                     "/search?format=json&q=a&q=b", "/wikipedia/ja?action=edit&format=json",
                     "/wikipedia/ja?action=query&format=json&list=users", "/wikipedia/ja/../../evil"]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                request_path(path)
        self.assertIn("titles=test", request_path(WIKI))

    def test_fortune_wikipedia_title_and_intro_queries(self):
        base = "/wikipedia/ja?action=query&format=json&formatversion=2&redirects=1&titles=Film+A%7CFilm+B"
        self.assertIn("prop=pageprops", request_path(base + "&prop=pageprops"))
        extracts = request_path(base + "&prop=extracts%7Cpageprops&exintro=1&explaintext=1&exlimit=2")
        self.assertIn("prop=extracts%7Cpageprops", extracts)
        self.assertIn("exlimit=2", extracts)

    def test_wiki_destination_and_identity_are_fixed(self):
        class Response:
            status = 200
            headers = {"Content-Type": "application/json"}
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self, limit): return b'{"query": {}}'

        with patch("gateway.urlopen", return_value=Response()) as fetch:
            wikipedia_fetch(WIKI)
        request = fetch.call_args.args[0]
        self.assertTrue(request.full_url.startswith("https://ja.wikipedia.org/w/api.php?"))
        self.assertIn("maxlag=5", request.full_url)
        self.assertIn("bot-tan-search-gateway", request.get_header("User-agent"))
        self.assertIsNone(request.get_header("Authorization"))
        self.assertEqual(retry_seconds("120"), 120)
        self.assertEqual(retry_seconds(None), 180)



def billed(path):
    """A web search answered by a provider (so it counts against the allowance)."""
    return Reply(200, json.dumps({"results": [], "infoboxes": [], "provider": "exa"}).encode())


def spending(budget):
    """Like api_search: a billed answer takes one slot of the allowance."""
    return lambda path: (budget.take("exa") if path.startswith("/search?") else None, billed(path))[1]


class FakeClock:
    def __init__(self, start=1_800_000_000.0):
        self.now = start

    def __call__(self):
        return self.now


class AllocationTests(unittest.TestCase):
    def test_tiers_reserves_and_caps(self):
        allocation = Allocation(mode="enforce")
        # 46 left: above high 30 + mid 15, everyone may search.
        for source in ["live-research", "knowledge-card", "topic-song", "other"]:
            self.assertIsNone(allocation.decide(source, 46, 0), source)
        # Low priority gives way first, then mid; high always proceeds.
        self.assertEqual(allocation.decide("topic-song", 45, 0), "reserve")
        self.assertIsNone(allocation.decide("knowledge-card", 45, 0))
        self.assertEqual(allocation.decide("knowledge-card", 30, 0), "reserve")
        self.assertEqual(allocation.decide("other", 30, 0), "reserve", "unknown sources are mid")
        self.assertEqual(allocation.decide("calendar", 30, 0), "reserve")
        for source in ["live-research", "grounding", "character"]:
            self.assertIsNone(allocation.decide(source, 1, 0), source)
        self.assertEqual(allocation.decide("topic-song", 100, 20), "source_cap")
        self.assertIsNone(allocation.decide("topic-song", 100, 19))
        self.assertEqual(allocation.decide("probe", 100, 5), "source_cap")
        # Emoji explanations (nagi_client #480) back off first and stop at 20 a day.
        self.assertEqual(allocation.decide("emoji-explain", 45, 0), "reserve")
        self.assertEqual(allocation.decide("emoji-explain", 100, 20), "source_cap")
        self.assertIsNone(allocation.decide("emoji-explain", 100, 19))
        self.assertIsNone(Allocation(mode="off").decide("topic-song", 0, 99))

    def test_settings_merge_and_fail_open(self):
        merged = Allocation.parse('{"caps": {"topic-song": 30, "probe": null}, "tiers": {"radio": "low"},'
                                  ' "reserve": {"mid": 5}}')
        self.assertEqual(merged["caps"], {"topic-song": 30, "emoji-explain": 20})
        self.assertEqual(merged["tiers"]["radio"], "low")
        self.assertEqual(merged["tiers"]["grounding"], "high")
        self.assertEqual(merged["reserve"], {"high": 30, "mid": 5})
        self.assertEqual(Allocation.from_env({}).mode, "observe", "observe is the default")
        self.assertEqual(Allocation.from_env({"SEARCH_ALLOCATION_MODE": "enforce"}).mode, "enforce")
        with self.assertLogs(level="WARNING"):
            self.assertEqual(Allocation.from_env({"SEARCH_ALLOCATION_MODE": "enfroce"}).mode, "observe")
        for broken in ['{"caps": {"topic-song": -1}}', '{"tiers": {"x": "top"}}', '{"reserve": {"low": 1}}',
                       '{"limits": {}}', '[1]', '{bad', '{"caps": {"topic-song": "20"}}', '{"caps": []}']:
            with self.subTest(broken=broken), self.assertLogs(level="WARNING"):
                allocation = Allocation.from_env({"SEARCH_ALLOCATION_MODE": "enforce", "SEARCH_ALLOCATION": broken})
                self.assertEqual(allocation.mode, "off")
                self.assertIsNone(allocation.decide("topic-song", 0, 99))

    def test_seconds_map_falls_back_to_defaults(self):
        defaults = {"grounding": 10.0}
        self.assertEqual(seconds_map({"X": '{"radio": 5}'}, "X", defaults), {"grounding": 10.0, "radio": 5.0})
        for broken in ['{"radio": -1}', '{"radio": "5"}', '[5]', '{oops']:
            with self.subTest(broken=broken), self.assertLogs(level="WARNING"):
                self.assertEqual(seconds_map({"X": broken}, "X", defaults), defaults)


class AllocationQueueTests(unittest.TestCase):
    def queue(self, budget, mode, fetch=None, **kwargs):
        calls = []
        fetch = fetch or spending(budget)
        queue = SearchQueue(lambda p: (calls.append(p), fetch(p))[1], interval=0, budget=budget,
                            allocation=Allocation(mode=mode), **kwargs)
        self.addCleanup(queue.close)
        return queue, calls

    def test_observe_counts_but_never_refuses(self):
        budget = DailyBudget({"exa": 40})  # 40 left: inside the low-priority reserve.
        queue, calls = self.queue(budget, "observe")
        with self.assertLogs(level="INFO") as logs:
            reply, state = queue.submit(SEARCH, "topic-song")
            self.assertEqual(reply.result(1).status, 200)
        self.assertEqual(state, "miss")
        self.assertEqual(calls, [SEARCH])
        self.assertTrue(any("search_allocation" in line and '"would_reject": true' in line for line in logs.output))
        stats = queue.snapshot()
        self.assertEqual(stats["allocation_observed"], 1)
        self.assertEqual(stats["sources"]["topic-song"]["allocation_observed"], 1)
        self.assertEqual(stats["allocation"]["mode"], "observe")

    def test_enforce_keeps_the_reserve_for_high_priority(self):
        budget = DailyBudget({"exa": 40})
        queue, calls = self.queue(budget, "enforce")
        refused, state = queue.submit(SEARCH + "1", "topic-song")
        self.assertEqual(state, "allocation")
        self.assertEqual((refused.result().status, refused.result().scope), (429, "budget"))
        self.assertEqual(queue.submit(SEARCH + "2", "knowledge-card")[0].result(1).status, 200)
        self.assertEqual(queue.submit(SEARCH + "3", "live-research")[0].result(1).status, 200)
        self.assertEqual(calls, [SEARCH + "2", SEARCH + "3"], "nothing sent for the refused source")
        self.assertEqual(queue.snapshot()["cooldown_seconds"], 0, "allocation 429 must not pause the gateway")
        # Simulate the day running down to the high reserve: mid stops, high continues.
        for _ in range(8):
            budget.take("exa")
        self.assertEqual(budget.remaining(), 30)
        self.assertEqual(queue.submit(SEARCH + "4", "knowledge-card")[1], "allocation")
        for source in ["live-research", "grounding"]:
            self.assertEqual(queue.submit(SEARCH + source, source)[0].result(1).status, 200)
        self.assertEqual(queue.snapshot()["sources"]["knowledge-card"]["allocation_rejected"], 1)

    def test_source_cap_uses_billed_searches_per_source(self):
        budget = DailyBudget({"exa": 1000})
        queue, calls = self.queue(budget, "enforce")
        for index in range(20):
            self.assertEqual(queue.submit(f"{SEARCH}{index}", "topic-song")[0].result(1).status, 200)
        self.assertEqual(budget.snapshot()["by_source"], {"topic-song": 20})
        self.assertEqual(queue.submit(SEARCH + "x", "topic-song")[1], "allocation")
        self.assertEqual(queue.submit(SEARCH + "x", "grounding")[0].result(1).status, 200)
        self.assertEqual(len(calls), 21)

    def test_unknown_sources_are_logged_with_their_header(self):
        queue, _ = self.queue(DailyBudget({"exa": 100}), "observe")
        with self.assertLogs(level="INFO") as logs:
            queue.submit(WIKI, "calendar-\nweb", client="172.17.0.1", user_agent="Python-urllib/3.12")[0].result(1)
        line = next(line for line in logs.output if "search_unknown_source" in line)
        self.assertIn("calendar-?web", line)
        self.assertIn("Python-urllib/3.12", line)
        self.assertIn("other", queue.snapshot()["sources"])


class CacheTests(unittest.TestCase):
    def queue(self, fetch=None, **kwargs):
        calls = []
        fetch = fetch or (spending(kwargs["budget"]) if kwargs.get("budget") else billed)
        queue = SearchQueue(lambda p: (calls.append(p), fetch(p))[1], interval=0, **kwargs)
        self.addCleanup(queue.close)
        return queue, calls

    def test_freshness_is_judged_by_the_asking_source(self):
        clock = FakeClock()
        queue, calls = self.queue(clock=clock)
        queue.submit(SEARCH, "live-research")[0].result(1)
        clock.now += 7 * 3600  # Older than live research's 6 h, younger than grounding's 24 h.
        self.assertEqual(queue.submit(SEARCH, "grounding")[1], "hit")
        self.assertEqual(queue.submit(SEARCH, "live-research")[0].result(1).status, 200)
        self.assertEqual(len(calls), 2)
        clock.now += 6 * DAY
        self.assertEqual(queue.submit(SEARCH, "knowledge-card")[1], "hit")
        self.assertEqual(queue.submit(SEARCH, "character")[1], "hit")

    def test_exhausted_budget_serves_stale_answers_without_spending(self):
        clock = FakeClock()
        budget = DailyBudget({"exa": 1})
        queue, calls = self.queue(clock=clock, budget=budget)
        queue.submit(SEARCH, "topic-song")[0].result(1)
        self.assertFalse(budget.available())
        clock.now += 10 * DAY  # Expired for topic-song (7 days), within 30 days.
        with self.assertLogs(level="INFO") as logs:
            stale, state = queue.submit(SEARCH, "topic-song")
        self.assertEqual((state, stale.result().status), ("stale", 200))
        self.assertTrue(any("search_rejected" in line and '"served": "stale"' in line for line in logs.output))
        # Live research only takes stale answers up to a day old.
        self.assertEqual(queue.submit(SEARCH, "live-research")[1], "budget")
        self.assertEqual(calls, [SEARCH])
        self.assertEqual(budget.snapshot()["used"], {"exa": 1})
        self.assertEqual(queue.snapshot()["stale_hits"], 1)
        clock.now += 21 * DAY
        self.assertEqual(queue.submit(SEARCH, "topic-song")[1], "budget", "nothing older than 30 days")

    def test_live_research_takes_a_day_old_stale_answer(self):
        clock = FakeClock()
        budget = DailyBudget({"exa": 1})
        queue, _ = self.queue(clock=clock, budget=budget)
        queue.submit(SEARCH, "live-research")[0].result(1)
        clock.now += 12 * 3600
        self.assertEqual(queue.submit(SEARCH, "live-research")[1], "stale")

    def test_enforced_allocation_also_serves_stale(self):
        clock = FakeClock()
        budget = DailyBudget({"exa": 46})  # 45 left after the first search: inside the low reserve.
        queue, calls = self.queue(clock=clock, budget=budget, allocation=Allocation(mode="enforce"))
        queue.submit(SEARCH, "topic-song")[0].result(1)
        clock.now += 8 * DAY
        self.assertEqual(queue.submit(SEARCH, "topic-song")[1], "stale")
        self.assertEqual(calls, [SEARCH])

    def test_only_owner_approved_sources_are_written_to_disk(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "cache.sqlite")
            disk = DiskCache(path)
            queue, calls = self.queue(disk=disk)
            for index, source in enumerate(["knowledge-card", "topic-song", "character", "grounding",
                                            "live-research", "other"]):
                queue.submit(f"{SEARCH}{index}", source)[0].result(1)
            self.assertEqual(disk.count(), 3)
            self.assertIsNone(disk.get(SEARCH + "3"), "grounding stays in memory")
            self.assertIsNone(disk.get(SEARCH + "4"), "live research stays in memory")
            with open(path, "rb") as file:
                self.assertNotIn(b"q=test0", file.read(), "keys are hashed")
            queue.close()
            # A restart keeps the persisted answers.
            again, calls = self.queue(disk=DiskCache(path))
            self.assertEqual(again.submit(SEARCH + "0", "knowledge-card")[1], "hit")
            self.assertEqual(again.submit(SEARCH + "3", "grounding")[1], "miss")
            self.assertEqual(again.snapshot()["disk_loads"], 1)

    def test_disk_limits_and_age(self):
        with tempfile.TemporaryDirectory() as directory:
            disk = DiskCache(os.path.join(directory, "cache.sqlite"), max_entries=2, max_bytes=25)
            disk.put("/a", 100.0, b"x" * 10, max_age=50)
            disk.put("/b", 110.0, b"x" * 10, max_age=50)
            disk.put("/c", 120.0, b"x" * 10, max_age=50)
            self.assertIsNone(disk.get("/a"), "oldest dropped past max_entries")
            disk.put("/d", 200.0, b"x" * 20, max_age=50)
            self.assertEqual(disk.count(), 1, "older than max_age and over max_bytes dropped")
            self.assertEqual(disk.get("/d"), (200.0, b"x" * 20))

    def test_broken_disk_falls_back_to_memory(self):
        with tempfile.TemporaryDirectory() as directory:
            disk = DiskCache(os.path.join(directory, "cache.sqlite"))
            disk.close()  # Any later call raises sqlite3.ProgrammingError.
            queue, calls = self.queue(disk=disk)
            with self.assertLogs(level="WARNING"):
                self.assertEqual(queue.submit(SEARCH, "character")[0].result(1).status, 200)
            self.assertIsNone(queue.disk)
            self.assertEqual(queue.submit(SEARCH, "character")[1], "hit")
            with open(os.path.join(directory, "bad.sqlite"), "wb") as file:
                file.write(b"not a database" * 100)
            with self.assertLogs(level="WARNING"):
                self.assertIsNone(open_disk_cache(os.path.join(directory, "bad.sqlite")))
            self.assertIsNone(open_disk_cache(None))

    def test_wikipedia_does_not_go_to_disk_or_stale(self):
        with tempfile.TemporaryDirectory() as directory:
            clock = FakeClock()
            disk = DiskCache(os.path.join(directory, "cache.sqlite"))
            queue, calls = self.queue(fetch=result, disk=disk, clock=clock, budget=DailyBudget({"exa": 0}))
            queue.submit(WIKI, "knowledge-card")[0].result(1)
            self.assertEqual(disk.count(), 0)
            clock.now += 7 * 3600
            self.assertEqual(queue.submit(WIKI, "knowledge-card")[0].result(1).status, 200)
            self.assertEqual(len(calls), 2)


class BudgetTests(unittest.TestCase):
    def test_take_refund_close_and_day_rollover(self):
        now = [datetime(2026, 11, 19, 23, 59, tzinfo=JST)]
        budget = DailyBudget({"tavily": 2, "exa": 1}, now=lambda: now[0])
        self.assertTrue(budget.take("tavily"))
        self.assertTrue(budget.take("tavily"))
        self.assertFalse(budget.take("tavily"))
        budget.refund("tavily")
        self.assertTrue(budget.take("tavily"))
        budget.close_for_today("exa")
        self.assertFalse(budget.available())
        self.assertEqual(budget.seconds_until_reset(), 60)
        now[0] = datetime(2026, 11, 20, 0, 0, 1, tzinfo=JST)
        self.assertTrue(budget.available())
        self.assertTrue(budget.take("exa"))

    def test_usage_survives_restart_only_on_the_same_day(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "budget.json")
            day = lambda: datetime(2026, 11, 19, 12, tzinfo=JST)
            first = DailyBudget({"tavily": 2}, path, now=day)
            first.take("tavily")
            first.take("tavily")
            self.assertFalse(DailyBudget({"tavily": 2}, path, now=day).take("tavily"))
            next_day = DailyBudget({"tavily": 2}, path, now=lambda: datetime(2026, 11, 20, 1, tzinfo=JST))
            self.assertTrue(next_day.take("tavily"))
            first.note_use("topic-song")
            same_day = DailyBudget({"tavily": 2}, path, now=day)
            self.assertEqual(same_day.source_used("topic-song"), 1)
            self.assertEqual(same_day.snapshot()["by_source"], {"topic-song": 1})
            self.assertEqual(same_day.remaining(), 0)
            self.assertEqual(DailyBudget({"tavily": 2}, path, now=lambda: datetime(2026, 11, 20, 1, tzinfo=JST))
                             .source_used("topic-song"), 0)
            with open(path, "w") as file:
                file.write("{broken")
            self.assertTrue(DailyBudget({"tavily": 1}, path, now=day).take("tavily"))


class ApiSearchTests(unittest.TestCase):
    PATH = request_path("/search?format=json&q=%E8%B6%85%E8%9E%8D%E5%90%88&language=ja")

    def test_falls_back_and_returns_searxng_shape(self):
        seen = []
        def tavily(key, query, language):
            seen.append(("tavily", query, language))
            raise ProviderError("HTTP 432", quota=True)
        def exa(key, query, language):
            seen.append(("exa", query, language))
            return [{"title": "超融合", "url": "https://example.test/a", "content": "x", "engine": "exa"},
                    {"title": "", "url": "https://example.test/b", "content": "dropped", "engine": "exa"}]
        budget = DailyBudget({"tavily": 5, "exa": 5})
        reply = api_search(self.PATH, [("tavily", tavily, "k1"), ("exa", exa, "k2")], budget)
        body = json.loads(reply.body)
        self.assertEqual(reply.status, 200)
        self.assertEqual(body["provider"], "exa")
        self.assertEqual([item["url"] for item in body["results"]], ["https://example.test/a"])
        self.assertEqual(body["unresponsive_engines"], [])
        self.assertEqual(seen, [("tavily", "超融合", "ja"), ("exa", "超融合", "ja")])
        # Quota answer closes Tavily for the day; Exa's slot is spent.
        self.assertEqual(budget.snapshot()["used"], {"tavily": 5, "exa": 1})

    def test_engines_parameter_sets_provider_order(self):
        seen = []
        def make(name):
            return lambda key, query, language: (seen.append(name), [])[1]
        providers = [("tavily", make("tavily"), "k1"), ("exa", make("exa"), "k2")]
        budget = DailyBudget({"tavily": 5, "exa": 5})
        api_search(request_path("/search?format=json&q=x&engines=exa,tavily"), providers, budget)
        api_search(request_path("/search?format=json&q=y"), providers, budget)
        self.assertEqual(seen, ["exa", "tavily"])

    def test_transient_failures_are_refunded(self):
        def broken(key, query, language):
            raise ProviderError("HTTP 500")
        budget = DailyBudget({"tavily": 5})
        reply = api_search(self.PATH, [("tavily", broken, "k")], budget)
        self.assertEqual(reply.status, 502)
        self.assertEqual(budget.snapshot()["used"], {"tavily": 0})

    def test_exhausted_budget_is_a_budget_scoped_429(self):
        calls = []
        budget = DailyBudget({"tavily": 0})
        reply = api_search(self.PATH, [("tavily", lambda *a: calls.append(a), "k")], budget)
        self.assertEqual((reply.status, reply.scope), (429, "budget"))
        self.assertLessEqual(reply.retry_after, 3600)
        self.assertEqual(calls, [])

    def test_providers_need_keys_and_keep_order(self):
        providers, limits = configured_providers({"WEB_SEARCH_PROVIDERS": "exa,tavily", "TAVILY_API_KEY": "t",
                                                  "EXA_API_KEY": "e", "EXA_DAILY_LIMIT": "10"})
        self.assertEqual([name for name, _, _ in providers], ["exa", "tavily"])
        self.assertEqual(limits, {"exa": 10, "tavily": 32})
        self.assertEqual([name for name, _, _ in configured_providers({"EXA_API_KEY": "e"})[0]], ["exa"])
        with self.assertRaises(ValueError):
            configured_providers({})
        with self.assertRaises(ValueError):
            configured_providers({"WEB_SEARCH_PROVIDERS": "yahoo", "YAHOO_API_KEY": "x"})


if __name__ == "__main__":
    unittest.main()

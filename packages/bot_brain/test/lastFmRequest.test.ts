import assert from "node:assert/strict";
import test from "node:test";
import {
  createLastFmRequester,
  DEFAULT_LASTFM_CIRCUIT_COOLDOWN_MS,
  lastFmCircuitCooldownMs,
  LastFmRateLimitError,
  LastFmUnavailableError,
  warnUnlessLastFmUnavailable,
} from "../src/api/lastfm/request.js";
import { getLastFmArtistTags, getLastFmTrackInfo } from "../src/api/lastfm/index.js";

const params = (method: string) => new URLSearchParams({ method, api_key: "test-key" });
const ok = () => new Response(JSON.stringify({ message: "ok" }));

function fixture() {
  let time = Date.parse("2026-09-24T00:00:00Z");
  const request = createLastFmRequester({
    now: () => time,
    sleep: async (ms) => { time += ms; },
  });
  return { request, now: () => time, advance: (ms: number) => { time += ms; } };
}

test("並列の異なるメソッドを1000ms以上離し、同じ問い合わせは1通信にまとめる", async () => {
  const f = fixture();
  const starts: number[] = [];
  let active = 0;
  const fetchImpl: typeof fetch = async () => {
    assert.equal(active++, 0);
    starts.push(f.now());
    await Promise.resolve();
    active--;
    return ok();
  };
  const a = f.request(params("track.getInfo"), fetchImpl);
  const duplicate = f.request(params("track.getInfo"), fetchImpl);
  const b = f.request(params("artist.getInfo"), fetchImpl);
  assert.equal(a, duplicate);
  await Promise.all([a, duplicate, b]);
  assert.equal(starts.length, 2);
  assert.equal(starts[1]! - starts[0]!, 1_000);
  await f.request(params("track.getInfo"), fetchImpl);
  assert.equal(starts.length, 3);
});

for (const retryAfter of ["120", "Thu, 24 Sep 2026 00:02:00 GMT", "invalid", null]) {
  test(`429後はキューと新規通信を停止し、待機期限後に回復する: ${retryAfter}`, async () => {
    const f = fixture();
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return calls === 1 ? new Response("rate limited", {
        status: 429, headers: retryAfter ? { "Retry-After": retryAfter } : {},
      }) : ok();
    };
    const results = await Promise.allSettled([
      f.request(params("track.getInfo"), fetchImpl),
      f.request(params("artist.getInfo"), fetchImpl),
    ]);
    for (const result of results) {
      assert.equal(result.status, "rejected");
      if (result.status === "rejected") assert.ok(result.reason instanceof LastFmRateLimitError);
    }
    assert.equal(calls, 1);
    const cooldown = retryAfter === "invalid" || retryAfter === null ? 60_000 : 120_000;
    f.advance(cooldown - 1);
    await assert.rejects(f.request(params("tag.getTopTracks"), fetchImpl), LastFmRateLimitError);
    assert.equal(calls, 1);
    f.advance(1);
    await f.request(params("tag.getTopTracks"), fetchImpl);
    assert.equal(calls, 2);
  });
}

test("HTTP 200のAPI error 29も全メソッドの通信を止める", async () => {
  const f = fixture();
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ error: 29, message: "Rate limit exceeded" }));
  };
  await assert.rejects(f.request(params("track.search"), fetchImpl), LastFmRateLimitError);
  await assert.rejects(f.request(params("artist.search"), fetchImpl), LastFmRateLimitError);
  assert.equal(calls, 1);
});

test("通常のAPIエラー後はキューが回復し、エラーを成功キャッシュしない", async () => {
  const f = fixture();
  let calls = 0;
  const fetchImpl: typeof fetch = async () => ++calls === 1
    ? new Response(JSON.stringify({ error: 6, message: "Invalid parameters" })) : ok();
  await assert.rejects(f.request(params("track.search"), fetchImpl), /Last.fm API 6/);
  await f.request(params("track.search"), fetchImpl);
  assert.equal(calls, 2);
});

test("公開APIの曲詳細とアーティスト情報も同じクールダウンを共有する", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => { calls++; return new Response(null, { status: 429 }); };
  const options = { apiKey: "test-key", fetchImpl };
  await assert.rejects(getLastFmTrackInfo("title", "artist", options), LastFmRateLimitError);
  await assert.rejects(getLastFmArtistTags("artist", options), LastFmRateLimitError);
  assert.equal(calls, 1);
});

function circuitFixture() {
  let time = Date.parse("2026-12-06T00:00:00Z");
  const logs: string[] = [];
  const request = createLastFmRequester({
    now: () => time,
    sleep: async (ms) => { time += ms; },
    circuitCooldownMs: 6 * 60 * 60 * 1_000,
    info: (message) => logs.push(message),
    warn: (message) => logs.push(message),
  });
  return { request, logs, advance: (ms: number) => { time += ms; } };
}

const circuitLogs = (logs: string[]) => logs.filter((line) => line.includes("circuit="));

for (const [label, response] of [
  ["HTTP 403", () => new Response(JSON.stringify({ error: 33, message: "Pro Required" }), { status: 403 })],
  ["API error 33", () => new Response(JSON.stringify({ error: 33, message: "Pro Required" }))],
  ["API error 26", () => new Response(JSON.stringify({ error: 26, message: "Suspended API key" }))],
  ["API error 10", () => new Response(JSON.stringify({ error: 10, message: "Invalid API key" }))],
] as const) {
  test(`${label} で遮断し、遮断中は全メソッドの通信を送らない`, async () => {
    const f = circuitFixture();
    let calls = 0;
    const fetchImpl: typeof fetch = async () => { calls++; return response(); };
    assert.equal(f.request.isAvailable(), true);
    await assert.rejects(f.request(params("tag.getTopTracks"), fetchImpl), LastFmUnavailableError);
    await assert.rejects(f.request(params("track.getInfo"), fetchImpl), LastFmUnavailableError);
    await assert.rejects(f.request(params("artist.search"), fetchImpl), LastFmUnavailableError);
    assert.equal(calls, 1);
    assert.equal(f.request.isAvailable(), false);
    assert.equal(circuitLogs(f.logs).length, 1);
    assert.match(circuitLogs(f.logs)[0]!, /service=lastfm circuit=open until=2026-12-06T06:00:00\.000Z/);
  });
}

test("遮断期限が過ぎたら解除を1行記録して通信を再開し、また恒常エラーなら遮断し直す", async () => {
  const f = circuitFixture();
  let calls = 0;
  let healthy = false;
  const fetchImpl: typeof fetch = async () => {
    calls++;
    return healthy ? ok() : new Response("forbidden", { status: 403 });
  };
  await assert.rejects(f.request(params("tag.getTopTracks"), fetchImpl), LastFmUnavailableError);
  f.advance(6 * 60 * 60 * 1_000 - 1);
  assert.equal(f.request.isAvailable(), false);
  await assert.rejects(f.request(params("track.search"), fetchImpl), LastFmUnavailableError);
  assert.equal(calls, 1);

  f.advance(1);
  assert.equal(f.request.isAvailable(), true);
  await assert.rejects(f.request(params("track.search"), fetchImpl), LastFmUnavailableError);
  assert.equal(calls, 2);
  assert.deepEqual(circuitLogs(f.logs).map((line) => line.match(/circuit=(\w+)/)?.[1]), ["open", "closed", "open"]);

  f.advance(6 * 60 * 60 * 1_000);
  healthy = true;
  await f.request(params("track.search"), fetchImpl);
  await f.request(params("artist.search"), fetchImpl);
  assert.equal(calls, 4);
  assert.equal(circuitLogs(f.logs).length, 4);
  assert.equal(f.request.isAvailable(), true);
});

test("遮断の期間は env で変えられ、不正値なら既定の6時間に戻す", () => {
  const warnings: string[] = [];
  assert.equal(lastFmCircuitCooldownMs(undefined), DEFAULT_LASTFM_CIRCUIT_COOLDOWN_MS);
  assert.equal(lastFmCircuitCooldownMs("600000"), 600_000);
  assert.equal(lastFmCircuitCooldownMs("10", (message) => warnings.push(message)), DEFAULT_LASTFM_CIRCUIT_COOLDOWN_MS);
  assert.equal(lastFmCircuitCooldownMs("abc", (message) => warnings.push(message)), DEFAULT_LASTFM_CIRCUIT_COOLDOWN_MS);
  assert.equal(warnings.length, 2);
  assert.equal(DEFAULT_LASTFM_CIRCUIT_COOLDOWN_MS, 6 * 60 * 60 * 1_000);
});

test("遮断による失敗だけは WARN を出さない", () => {
  const warned: string[] = [];
  const warn = (message: string) => { warned.push(message); };
  warnUnlessLastFmUnavailable("unavailable", new LastFmUnavailableError(0, "http_403"), warn);
  warnUnlessLastFmUnavailable("other", new Error("Last.fm HTTP 500"), warn);
  assert.deepEqual(warned, ["other"]);
});

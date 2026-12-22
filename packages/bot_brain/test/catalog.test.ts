import assert from "node:assert/strict";
import test from "node:test";
import { spotifySearchUrl } from "@bsky-affirmative-bot/shared-configs";
import {
  catalogCircuitCooldownMs,
  catalogImageUrl,
  CatalogRateLimitError,
  CatalogUnavailableError,
  createCatalogRequester,
  DEFAULT_CATALOG_CIRCUIT_COOLDOWN_MS,
  getItunesTopSongs,
  itunesArtwork,
  resolveSongCard,
  searchDeezerTracks,
  searchItunesSongs,
  songCardFromTrack,
  warnUnlessCatalogPaused,
  type CatalogTrack,
} from "../src/api/catalog/index.js";

const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);

function fixture(options: Partial<Parameters<typeof createCatalogRequester>[0]> = {}) {
  let time = Date.parse("2026-12-06T00:00:00Z");
  const logs: string[] = [];
  const request = createCatalogRequester({
    service: "itunes",
    intervalMs: 3_000,
    rateLimitStatuses: [403, 429],
    circuitThreshold: 3,
    circuitCooldownMs: 30 * 60_000,
    now: () => time,
    sleep: async (ms) => { time += ms; },
    info: (message) => logs.push(message),
    warn: (message) => logs.push(message),
    ...options,
  });
  return { request, logs, now: () => time, advance: (ms: number) => { time += ms; } };
}

test("同じサービスへの送信は直列にして間隔を空け、同じURLは1通信にまとめる", async () => {
  const f = fixture();
  const starts: number[] = [];
  const fetchImpl: typeof fetch = async () => { starts.push(f.now()); return json({ ok: true }); };
  const a = f.request("search.song", "https://itunes.apple.com/search?term=a", fetchImpl);
  const duplicate = f.request("search.song", "https://itunes.apple.com/search?term=a", fetchImpl);
  const b = f.request("search.song", "https://itunes.apple.com/search?term=b", fetchImpl);
  assert.equal(a, duplicate);
  await Promise.all([a, b]);
  assert.equal(starts.length, 2);
  assert.equal(starts[1]! - starts[0]!, 3_000);
});

test("カタログはリダイレクトを拒否し、申告サイズと実際の本文を制限する", async () => {
  const { request } = fixture();
  const url = "https://itunes.apple.com/search?term=test";
  await assert.rejects(request("search.song", url, async (_url, init) => {
    assert.equal(init?.redirect, "error");
    return new Response(null, { status: 302, headers: { Location: "https://example.test/" } });
  }), /HTTP 302/);
  await assert.rejects(request("search.song", url, async () => json({}, {
    headers: { "Content-Length": "1000001" },
  })), /exceeds the byte limit/);
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(600_000));
      controller.enqueue(new Uint8Array(400_001));
    },
    cancel() { cancelled = true; },
  });
  await assert.rejects(request("search.song", url, async () => new Response(body)), /exceeds the byte limit/);
  assert.equal(cancelled, true);
});

test("レート制限（403/429）は待機に入り、その間の送信は通信しない", async () => {
  const f = fixture();
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls++;
    return calls === 1 ? new Response("slow down", { status: 403, headers: { "Retry-After": "120" } }) : json({});
  };
  await assert.rejects(f.request("search.song", "https://x.test/1", fetchImpl), CatalogRateLimitError);
  await assert.rejects(f.request("search.song", "https://x.test/2", fetchImpl), CatalogRateLimitError);
  assert.equal(calls, 1);
  assert.equal(f.request.isAvailable(), false);
  f.advance(120_000);
  await f.request("search.song", "https://x.test/3", fetchImpl);
  assert.equal(calls, 2);
});

test("カタログの Retry-After は最大7日まで適用する", async () => {
  const f = fixture();
  await assert.rejects(f.request("search.song", "https://itunes.apple.com/search", async () =>
    new Response(null, { status: 429, headers: { "Retry-After": "999999999999" } })),
  (error: unknown) => error instanceof CatalogRateLimitError && error.retryAt === f.now() + 604_800_000);
});

test("連続した失敗で遮断し、開始と解除を1行ずつだけ記録する", async () => {
  const f = fixture();
  let calls = 0;
  const failing: typeof fetch = async () => { calls++; return new Response("down", { status: 500 }); };
  for (let i = 0; i < 3; i++) await assert.rejects(f.request("search.song", `https://x.test/${i}`, failing));
  const opened = f.logs.filter((line) => line.includes("circuit=open"));
  assert.equal(opened.length, 1);
  assert.match(opened[0]!, /service=itunes circuit=open until=.* reason=http_500/);
  // 遮断中は通信もログも増やさない。
  const before = f.logs.length;
  for (let i = 0; i < 5; i++) await assert.rejects(f.request("search.song", `https://x.test/more${i}`, failing), CatalogUnavailableError);
  assert.equal(calls, 3);
  assert.equal(f.logs.length, before);
  assert.equal(f.request.isAvailable(), false);
  f.advance(30 * 60_000);
  assert.equal(f.request.isAvailable(), true);
  await f.request("search.song", "https://x.test/ok", async () => json({}));
  assert.equal(f.logs.filter((line) => line.includes("circuit=closed")).length, 1);
});

test("成功すれば失敗の数を戻し、間欠的な失敗では遮断しない", async () => {
  const f = fixture();
  let calls = 0;
  const flaky: typeof fetch = async () => (++calls % 2 ? new Response("x", { status: 500 }) : json({}));
  for (let i = 0; i < 6; i++) await f.request("search.song", `https://x.test/${i}`, flaky).catch(() => {});
  assert.equal(f.logs.some((line) => line.includes("circuit=open")), false);
});

test("Deezer の本文エラーは、制限超過なら待機、それ以外は失敗として数える", async () => {
  const f = fixture({
    service: "deezer", intervalMs: 200, rateLimitStatuses: [429],
    bodyError: (body) => {
      const error = (body as { error?: { code?: number } }).error;
      return error ? (error.code === 4 ? "rate_limit" : `code_${error.code}`) : null;
    },
  });
  await assert.rejects(f.request("search.track", "https://api.deezer.com/a", async () => json({ error: { code: 800 } })), /code_800/);
  await assert.rejects(f.request("search.track", "https://api.deezer.com/b", async () => json({ error: { code: 4 } })), CatalogRateLimitError);
});

test("遮断・待機による失敗は WARN に出さない", () => {
  const warned: string[] = [];
  warnUnlessCatalogPaused("x", new CatalogUnavailableError("itunes", 0, "http_500"), (message) => warned.push(message));
  warnUnlessCatalogPaused("x", new CatalogRateLimitError("deezer", 0), (message) => warned.push(message));
  warnUnlessCatalogPaused("real", new Error("boom"), (message) => warned.push(message));
  assert.deepEqual(warned, ["real"]);
});

test("遮断期間の設定は1分〜7日だけ受け付ける", () => {
  const warnings: string[] = [];
  assert.equal(catalogCircuitCooldownMs(undefined), DEFAULT_CATALOG_CIRCUIT_COOLDOWN_MS);
  assert.equal(catalogCircuitCooldownMs("600000"), 600_000);
  assert.equal(catalogCircuitCooldownMs("10", (message) => warnings.push(message)), DEFAULT_CATALOG_CIRCUIT_COOLDOWN_MS);
  assert.equal(warnings.length, 1);
});

test("ジャケットは mzstatic / dzcdn の https だけを使う", () => {
  assert.equal(catalogImageUrl("https://is1-ssl.mzstatic.com/a/600x600bb.jpg"), "https://is1-ssl.mzstatic.com/a/600x600bb.jpg");
  assert.equal(catalogImageUrl("https://cdn-images.dzcdn.net/images/cover/x/1000x1000.jpg"), "https://cdn-images.dzcdn.net/images/cover/x/1000x1000.jpg");
  for (const value of ["http://is1-ssl.mzstatic.com/a.jpg", "https://evil.test/a.jpg", "https://mzstatic.com.evil.test/a.jpg", "", undefined, 1]) {
    assert.equal(catalogImageUrl(value), undefined, String(value));
  }
  assert.equal(itunesArtwork("https://is1-ssl.mzstatic.com/x.jpg/100x100bb.jpg"), "https://is1-ssl.mzstatic.com/x.jpg/600x600bb.jpg");
  assert.equal(itunesArtwork("https://is1-ssl.mzstatic.com/x.jpg/170x170bb.png"), "https://is1-ssl.mzstatic.com/x.jpg/600x600bb.jpg");
});

test("iTunes の検索結果を曲名・歌手・ジャケット・ジャンルに整形する", async () => {
  let requested = "";
  const tracks = await searchItunesSongs("Perfume", {
    attribute: "artistTerm", limit: 2,
    fetchImpl: async (url) => {
      requested = String(url);
      return json({ results: [
        { trackName: "ポリリズム", artistName: "Perfume", collectionName: "GAME", artworkUrl100: "https://is1-ssl.mzstatic.com/a.jpg/100x100bb.jpg", primaryGenreName: "J-Pop" },
        { trackName: "", artistName: "Perfume" },
      ] });
    },
  });
  const url = new URL(requested);
  assert.equal(url.searchParams.get("country"), "jp");
  assert.equal(url.searchParams.get("attribute"), "artistTerm");
  assert.equal(url.searchParams.get("entity"), "song");
  assert.deepEqual(tracks, [{
    title: "ポリリズム", artist: "Perfume", rank: 1, album: "GAME",
    imageUrl: "https://is1-ssl.mzstatic.com/a.jpg/600x600bb.jpg", genre: "J-Pop",
  }]);
});

test("iTunes のジャンル別ランキング（旧RSS）を順位つきで整形し、1件だけの形も読む", async () => {
  let requested = "";
  const tracks = await getItunesTopSongs(29, {
    country: "jp",
    fetchImpl: async (url) => {
      requested = String(url);
      return json({ feed: { entry: [
        { "im:name": { label: "夜と青" }, "im:artist": { label: "supercell" },
          "im:image": [{ label: "https://is1-ssl.mzstatic.com/x.jpg/55x55bb.png" }, { label: "https://is1-ssl.mzstatic.com/x.jpg/170x170bb.png" }],
          category: { attributes: { label: "アニメ" } } },
        { "im:name": { label: "Second" }, "im:artist": { label: "Artist" } },
      ] } });
    },
  });
  assert.equal(requested, "https://itunes.apple.com/jp/rss/topsongs/limit=100/genre=29/json");
  assert.deepEqual(tracks.map((item) => [item.title, item.rank, item.imageUrl, item.genre]), [
    ["夜と青", 1, "https://is1-ssl.mzstatic.com/x.jpg/600x600bb.jpg", "アニメ"],
    ["Second", 2, undefined, undefined],
  ]);
  const single = await getItunesTopSongs(27, {
    fetchImpl: async () => json({ feed: { entry: { "im:name": { label: "Only" }, "im:artist": { label: "One" } } } }),
  });
  assert.deepEqual(single.map((item) => item.title), ["Only"]);
});

test("Deezer の検索結果を整形し、ジャケットは最大サイズを使う", async () => {
  const tracks = await searchDeezerTracks("米津玄師 Lemon", {
    fetchImpl: async () => json({ data: [
      { title: "Lemon", artist: { name: "米津玄師" }, album: { title: "Lemon", cover_big: "https://cdn-images.dzcdn.net/b.jpg", cover_xl: "https://cdn-images.dzcdn.net/xl.jpg" } },
    ] }),
  });
  assert.deepEqual(tracks, [{ title: "Lemon", artist: "米津玄師", rank: 1, album: "Lemon", imageUrl: "https://cdn-images.dzcdn.net/xl.jpg" }]);
});

test("応答の不正な項目を除き、要求件数までを処理する", async () => {
  const options = { limit: 2 };
  const results = await Promise.all([
    searchItunesSongs("Track", { ...options, fetchImpl: async () => json({ results: [
      null, { trackName: "Track", artistName: "Artist", collectionName: 42 }, { trackName: "Extra", artistName: "Artist" },
    ] }) }),
    getItunesTopSongs(29, { ...options, fetchImpl: async () => json({ feed: { entry: [
      { "im:name": { label: 42 } },
      { "im:name": { label: "Track" }, "im:artist": { label: "Artist" }, "im:image": {} },
      { "im:name": { label: "Extra" }, "im:artist": { label: "Artist" } },
    ] } }) }),
    searchDeezerTracks("Track", { ...options, fetchImpl: async () => json({ data: [
      { title: "Track", artist: { name: false } }, { title: "Track", artist: { name: "Artist" }, album: { title: [] } },
      { title: "Extra", artist: { name: "Artist" } },
    ] }) }),
  ]);
  for (const tracks of results) assert.deepEqual(tracks, [{ title: "Track", artist: "Artist", rank: 2 }]);
});

const item = (title: string, artist: string, imageUrl: string, extra: Partial<CatalogTrack> = {}): CatalogTrack =>
  ({ title, artist, rank: 1, imageUrl, ...extra });

test("曲カードは歌手と曲名が一致した結果のジャケットとSpotify検索リンクで作る", async () => {
  const terms: string[] = [];
  const card = await resolveSongCard("Lemon", "米津玄師", {
    searchItunes: async (term, options) => {
      terms.push(`itunes:${term}:${options?.country}`);
      return [
        item("Lemon (Cover)", "歌ってみた", "https://is1-ssl.mzstatic.com/cover.jpg"),
        item("Lemon", "米津玄師", "https://is1-ssl.mzstatic.com/lemon.jpg", { album: "Lemon", genre: "J-Pop" }),
      ];
    },
    searchDeezer: async (term) => { terms.push(`deezer:${term}`); return []; },
  });
  assert.deepEqual(terms, ["itunes:米津玄師 Lemon:jp", "deezer:米津玄師 Lemon"]);
  assert.deepEqual(card, {
    title: "Lemon", artist: "米津玄師", songUrl: spotifySearchUrl("米津玄師", "Lemon"),
    thumbnailUrl: "https://is1-ssl.mzstatic.com/lemon.jpg", album: "Lemon", genre: "J-Pop",
  });
});

test("歌手と曲名で外れたら曲名だけで引き直し、それでも無ければ null（推測で補わない）", async () => {
  const terms: string[] = [];
  const card = await resolveSongCard("夜に駆ける", "YOASOBI", {
    language: "English",
    searchItunes: async (term, options) => {
      terms.push(`${term}:${options?.country}`);
      return term === "夜に駆ける" ? [item("夜に駆ける", "YOASOBI", "https://is1-ssl.mzstatic.com/y.jpg")] : [];
    },
    searchDeezer: async () => [item("Other", "Someone", "https://cdn-images.dzcdn.net/o.jpg")],
  });
  assert.deepEqual(terms, ["YOASOBI 夜に駆ける:us", "夜に駆ける:us"]);
  assert.equal(card?.thumbnailUrl, "https://is1-ssl.mzstatic.com/y.jpg");
  const none = await resolveSongCard("Unknown", "Nobody", {
    searchItunes: async () => [], searchDeezer: async () => [item("Unknown", "Nobody", "")],
  });
  assert.equal(none, null);
});

test("片方のサービスが落ちていても、もう片方で曲カードを作る。両方落ちたら例外", async () => {
  const card = await resolveSongCard("Lemon", "米津玄師", {
    searchItunes: async () => { throw new Error("itunes HTTP 500"); },
    searchDeezer: async () => [item("Lemon", "米津玄師", "https://cdn-images.dzcdn.net/l.jpg")],
  });
  assert.equal(card?.thumbnailUrl, "https://cdn-images.dzcdn.net/l.jpg");
  await assert.rejects(resolveSongCard("Lemon", "米津玄師", {
    searchItunes: async () => { throw new Error("itunes HTTP 500"); },
    searchDeezer: async () => { throw new Error("deezer HTTP 500"); },
  }), /itunes HTTP 500/);
});

test("ジャケットを持つ検索結果は、追加の通信なしでカードになる", () => {
  assert.equal(songCardFromTrack({ title: "A", artist: "B", rank: 1 }), null);
  assert.deepEqual(songCardFromTrack(item("A", "B", "https://is1-ssl.mzstatic.com/a.jpg")), {
    title: "A", artist: "B", songUrl: spotifySearchUrl("B", "A"), thumbnailUrl: "https://is1-ssl.mzstatic.com/a.jpg",
  });
});

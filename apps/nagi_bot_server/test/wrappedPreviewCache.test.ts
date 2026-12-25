import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/unused";
const { WrappedPreviewCache, WrappedPreviewClosedError, WRAPPED_PREVIEW_STALE_MS, requestWrappedPreview } = await import(
  "../src/wrappedPreviewCache.js"
);
type Texts = import("../src/NagiWrappedFeature.js").WrappedPreviewTexts;

// 運営者のふりかえりプレビューの仮生成（docs/seasonal-preview.md）。LLM は呼ばず、生成の回数を数える。
const DID = "did:plc:operator";
const YEAR = 2026;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 呼ばれるたびに新しい保留を作る生成。テストから1件ずつ終わらせる。 */
function controllableGenerate() {
  const calls: Array<{ did: string; year: number; done: ReturnType<typeof deferred<Texts>> }> = [];
  const generate = (did: string, year: number) => {
    const done = deferred<Texts>();
    calls.push({ did, year, done });
    return done.promise;
  };
  return { calls, generate };
}

const texts = (review: string): Texts => ({ review, reviewLang: "ja", buzzwords: [{ term: "カレー", comment: "いいね" }] });

test("初回で生成を始め、終わったら同じ結果を使い回す（生成は1回）", async () => {
  let now = new Date("2026-12-25T12:00:00+09:00");
  const { calls, generate } = controllableGenerate();
  const cache = new WrappedPreviewCache(generate, () => now);

  assert.deepEqual(cache.request(DID, YEAR), { state: "generating" });
  assert.equal(calls.length, 1);
  now = new Date("2026-12-25T12:01:00+09:00");
  calls[0].done.resolve(texts("いい1年"));
  await cache.settled();

  const ready = cache.request(DID, YEAR);
  assert.equal(ready.state, "ready");
  assert.equal(ready.review, "いい1年");
  assert.equal(ready.reviewLang, "ja");
  assert.deepEqual(ready.buzzwords, [{ term: "カレー", comment: "いいね" }]);
  assert.equal(ready.generatedAt, "2026-12-25T03:01:00.000Z");
  for (let i = 0; i < 5; i += 1) assert.deepEqual(cache.request(DID, YEAR), ready);
  assert.equal(calls.length, 1);
});

test("同時の問い合わせ・生成中のポーリングでは、生成を増やさない（single-flight）", async () => {
  const { calls, generate } = controllableGenerate();
  const cache = new WrappedPreviewCache(generate, () => new Date("2026-12-25T12:00:00+09:00"));
  const snapshots = await Promise.all(Array.from({ length: 10 }, () => Promise.resolve().then(() => cache.request(DID, YEAR))));
  assert.ok(snapshots.every((s) => s.state === "generating"));
  // 生成中の refresh も新しい生成を始めない。
  assert.equal(cache.request(DID, YEAR, { refresh: true }).state, "generating");
  assert.equal(calls.length, 1);
  calls[0].done.resolve(texts("いい1年"));
  await cache.settled();
  assert.equal(cache.request(DID, YEAR).state, "ready");
  assert.equal(calls.length, 1);
});

test("refresh で作り直す。作り直し中は前の結果を返し、終わったら差し替える", async () => {
  let now = new Date("2026-12-25T12:00:00+09:00");
  const { calls, generate } = controllableGenerate();
  const cache = new WrappedPreviewCache(generate, () => now);
  cache.request(DID, YEAR);
  calls[0].done.resolve(texts("1回目"));
  await cache.settled();
  const first = cache.request(DID, YEAR);

  now = new Date("2026-12-25T13:00:00+09:00");
  const refreshing = cache.request(DID, YEAR, { refresh: true });
  assert.equal(calls.length, 2);
  assert.equal(refreshing.state, "generating");
  assert.equal(refreshing.review, "1回目");
  assert.equal(refreshing.generatedAt, first.generatedAt);
  // 作り直し中のポーリング（refresh なし）は同じ生成を待つ。
  assert.equal(cache.request(DID, YEAR).review, "1回目");
  assert.equal(calls.length, 2);

  calls[1].done.resolve(texts("2回目"));
  await cache.settled();
  const second = cache.request(DID, YEAR);
  assert.equal(second.state, "ready");
  assert.equal(second.review, "2回目");
  assert.equal(second.generatedAt, "2026-12-25T04:00:00.000Z");
  assert.equal(calls.length, 2);
});

test("失敗を覚え、refresh が来るまで作り直さない", async () => {
  const { calls, generate } = controllableGenerate();
  const cache = new WrappedPreviewCache(generate, () => new Date("2026-12-25T12:00:00+09:00"));
  cache.request(DID, YEAR);
  calls[0].done.reject(new Error("ollama down"));
  await cache.settled();
  for (let i = 0; i < 5; i += 1) assert.deepEqual(cache.request(DID, YEAR), { state: "failed" });
  assert.equal(calls.length, 1);

  assert.equal(cache.request(DID, YEAR, { refresh: true }).state, "generating");
  assert.equal(calls.length, 2);
  calls[1].done.resolve(texts("書けた"));
  await cache.settled();
  assert.equal(cache.request(DID, YEAR).review, "書けた");
});

test("作り直しが失敗したら、前の結果は出さず集計だけ（failed）", async () => {
  const { calls, generate } = controllableGenerate();
  const cache = new WrappedPreviewCache(generate, () => new Date("2026-12-25T12:00:00+09:00"));
  cache.request(DID, YEAR);
  calls[0].done.resolve(texts("1回目"));
  await cache.settled();
  cache.request(DID, YEAR, { refresh: true });
  calls[1].done.reject(new Error("boom"));
  await cache.settled();
  assert.deepEqual(cache.request(DID, YEAR), { state: "failed" });
});

test("終わらない生成は時間切れで失敗にし、その後も勝手に作り直さない", async () => {
  let now = new Date("2026-12-25T00:00:00+09:00");
  const { calls, generate } = controllableGenerate();
  const cache = new WrappedPreviewCache(generate, () => now);
  cache.request(DID, YEAR);
  now = new Date(now.getTime() + WRAPPED_PREVIEW_STALE_MS + 1);
  assert.deepEqual(cache.request(DID, YEAR), { state: "failed" });
  assert.deepEqual(cache.request(DID, YEAR), { state: "failed" });
  assert.equal(calls.length, 1);
});

test("キーは本人×年。別の人・別の年は別に作る", async () => {
  const { calls, generate } = controllableGenerate();
  const cache = new WrappedPreviewCache(generate, () => new Date("2026-12-25T12:00:00+09:00"));
  cache.request(DID, YEAR);
  cache.request("did:plc:other-operator", YEAR);
  cache.request(DID, YEAR);
  assert.deepEqual(calls.map((c) => [c.did, c.year]), [[DID, YEAR], ["did:plc:other-operator", YEAR]]);
});

test("公開時刻を過ぎたら問い合わせを断り、仮の結果を返さない（本番の結果に混ざらない）", async () => {
  let now = new Date("2026-12-25T23:59:00+09:00");
  const { calls, generate } = controllableGenerate();
  const cache = new WrappedPreviewCache(generate, () => now);
  cache.request(DID, YEAR);
  calls[0].done.resolve(texts("前日の仮"));
  await cache.settled();
  assert.equal(cache.request(DID, YEAR).review, "前日の仮");
  now = new Date("2026-12-26T00:00:00+09:00");
  await assert.rejects(
    requestWrappedPreview({ did: DID, year: YEAR }, cache, now),
    (error: unknown) => error instanceof WrappedPreviewClosedError && error.reason === "closed",
  );
  await assert.rejects(requestWrappedPreview({ did: DID, year: YEAR, refresh: true }, cache, now), WrappedPreviewClosedError);
  // キャッシュ自体も、公開時刻を過ぎた年の分を持ち越さない。
  assert.equal(cache.request(DID, YEAR).review, undefined);
});

import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.NAGI_BOT_DID ??= "did:plc:bot";

const { createJacketStore, smallArtwork, songJackets } = await import("../src/services/songJacket.js");
const { createPublicApp } = await import("../src/app.js");

const DID = "did:plc:owner";
const jacket = { body: new Uint8Array([1, 2, 3]), type: "image/jpeg" };
const keyOf = (path: string | undefined) => path!.split("/").at(-1)!;

test("ジャケットは、同時に取りに来ても1回だけ探し、見つかったものを覚える", async () => {
  const searched: string[] = [];
  const store = createJacketStore(async ({ title }) => {
    searched.push(title);
    return jacket;
  });
  const key = keyOf(store.path(DID, { title: "曲", artist: "歌手" }));
  assert.deepEqual(await Promise.all([store.get(key), store.get(key)]), [jacket, jacket]);
  // 同じ曲をもう一度出しても、探し直さない。
  assert.equal(keyOf(store.path(DID, { title: "曲", artist: "歌手" })), key);
  assert.equal(await store.get(key), jacket);
  assert.deepEqual(searched, ["曲"]);
});

test("ジャケットが無い・探せなかったときは、次に取りに来たときに探し直す", async () => {
  const results = [() => undefined, () => { throw new Error("down"); }, () => jacket];
  const store = createJacketStore(async () => results.shift()!());
  const key = keyOf(store.path(DID, { title: "曲", artist: "歌手" }));
  assert.equal(await store.get(key), undefined);
  await assert.rejects(store.get(key), /down/);
  assert.equal(await store.get(key), jacket);
});

test("ウィジェットに出していない曲は探さず、覚える数に上限がある", async () => {
  let searches = 0;
  const store = createJacketStore(async () => {
    searches++;
    return jacket;
  });
  assert.equal(await store.get("0".repeat(32)), undefined);
  const first = keyOf(store.path(DID, { title: "最初の曲", artist: "歌手" }));
  for (let n = 0; n < 500; n++) store.path(DID, { title: `曲${n}`, artist: "歌手" });
  assert.equal(store.has(first), false);
  assert.equal(searches, 0);
});

test("配信元の小さい画像を使い、知らない形の URL は変えない", () => {
  assert.equal(
    smallArtwork("https://is1-ssl.mzstatic.com/image/thumb/Music/a/b.jpg/600x600bb.jpg"),
    "https://is1-ssl.mzstatic.com/image/thumb/Music/a/b.jpg/250x250bb.jpg",
  );
  assert.equal(
    smallArtwork("https://cdn-images.dzcdn.net/images/cover/abc/1000x1000-000000-80-0-0.jpg"),
    "https://cdn-images.dzcdn.net/images/cover/abc/250x250-000000-80-0-0.jpg",
  );
  assert.equal(smallArtwork("https://cdn.dzcdn.net/cover.jpg"), "https://cdn.dzcdn.net/cover.jpg");
});

test("ジャケットの口は画像を長く、失敗をキャッシュさせずに返す", async (t) => {
  const server = createPublicApp().listen(0);
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const path = songJackets.path(DID, { title: "曲", artist: "歌手" })!;
  const get = t.mock.method(songJackets, "get", async () => jacket as typeof jacket | undefined);

  const found = await fetch(base + path);
  assert.equal(found.status, 200);
  assert.equal(found.headers.get("content-type"), "image/jpeg");
  assert.equal(found.headers.get("cache-control"), "public, max-age=86400, immutable");
  assert.deepEqual(new Uint8Array(await found.arrayBuffer()), jacket.body);

  get.mock.mockImplementation(async () => undefined);
  const missing = await fetch(base + path);
  assert.deepEqual([missing.status, missing.headers.get("cache-control")], [404, "no-store"]);
  get.mock.mockImplementation(async () => {
    throw new Error("down");
  });
  assert.equal((await fetch(base + path)).status, 502);
  assert.equal((await fetch(`${base}/api/app-jacket/${encodeURIComponent(DID)}/x`)).status, 400);
});

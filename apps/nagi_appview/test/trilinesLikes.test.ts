import assert from "node:assert/strict";
import test from "node:test";
import { TRILINES } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  LIKED_TTL_MS,
  NOT_LIKED_TTL_MS,
  backlinksCountUrl,
  createTrilinesLikeLookup,
} from "../src/services/trilinesLikes.js";
import { trilinesView } from "../src/queries/trilines.js";

const DIARY = `at://did:plc:alice/${TRILINES.diary}/3abc`;
const POST = "at://did:plc:alice/com.suibari.nagi.post/3abc";

/** collection ごとの total を返す偽 fetch。値が Error なら失敗応答にする。 */
function fakeFetch(totals: Record<string, number | Error | "bad">) {
  const calls: string[] = [];
  const fetch = async (input: string, init?: { headers?: Record<string, string> }) => {
    calls.push(input);
    assert.equal(init?.headers?.Accept, "application/json");
    const source = new URL(input).searchParams.get("source")!;
    const collection = source.replace(/:subject\.uri$/, "");
    const total = totals[collection];
    if (total instanceof Error) throw total;
    if (total === "bad") return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ total }) };
  };
  return { fetch, calls };
}

test("getBacklinksCount の URL を組み立てる", () => {
  const url = new URL(backlinksCountUrl(DIARY, TRILINES.like));
  assert.equal(url.origin, "https://constellation.microcosm.blue");
  assert.equal(url.pathname, "/xrpc/blue.microcosm.links.getBacklinksCount");
  assert.equal(url.searchParams.get("subject"), DIARY);
  assert.equal(url.searchParams.get("source"), `${TRILINES.like}:subject.uri`);
});

test("新コレクションに♡があれば true、日記以外は照会しない", async () => {
  const { fetch, calls } = fakeFetch({ [TRILINES.like]: 2, "blue.trilinesat.like": 0 });
  const lookup = createTrilinesLikeLookup({ fetch });
  const map = await lookup.getLikedMap([DIARY, POST, DIARY]);
  assert.deepEqual([...map], [[DIARY, true]]);
  assert.equal(calls.length, 2);
});

test("旧コレクションの♡だけでも true", async () => {
  const { fetch } = fakeFetch({ [TRILINES.like]: 0, "blue.trilinesat.like": 1 });
  assert.equal(await createTrilinesLikeLookup({ fetch }).lookup(DIARY), true);
});

test("片方が失敗しても、もう片方に♡があれば true", async () => {
  const { fetch } = fakeFetch({ [TRILINES.like]: 1, "blue.trilinesat.like": "bad" });
  assert.equal(await createTrilinesLikeLookup({ fetch }).lookup(DIARY), true);
});

test("照会に失敗したら undefined で、キャッシュせず次回また照会する", async () => {
  for (const failure of [new Error("network"), "bad" as const]) {
    const { fetch, calls } = fakeFetch({ [TRILINES.like]: failure, "blue.trilinesat.like": 0 });
    const lookup = createTrilinesLikeLookup({ fetch });
    assert.equal(await lookup.lookup(DIARY), undefined);
    assert.equal((await lookup.getLikedMap([DIARY])).size, 0);
    assert.equal(calls.length, 4);
  }
});

test("total が数値でない応答は失敗として扱う", async () => {
  const fetch = async () => ({ ok: true, status: 200, json: async () => ({ count: 1 }) });
  assert.equal(await createTrilinesLikeLookup({ fetch }).lookup(DIARY), undefined);
});

test("「ある」は長く、「無い」は短くキャッシュする", async () => {
  let now = 1_000_000;
  const totals: Record<string, number> = { [TRILINES.like]: 0, "blue.trilinesat.like": 0 };
  const { fetch, calls } = fakeFetch(totals);
  const lookup = createTrilinesLikeLookup({ fetch, now: () => now });

  assert.equal(await lookup.lookup(DIARY), false);
  totals[TRILINES.like] = 1;
  now += NOT_LIKED_TTL_MS - 1;
  assert.equal(await lookup.lookup(DIARY), false, "「無い」の TTL 内はキャッシュ");
  assert.equal(calls.length, 2);
  now += 1;
  assert.equal(await lookup.lookup(DIARY), true, "「無い」の TTL 切れで再照会");
  assert.equal(calls.length, 4);

  totals[TRILINES.like] = 0;
  now += LIKED_TTL_MS - 1;
  assert.equal(await lookup.lookup(DIARY), true, "「ある」の TTL 内はキャッシュ");
  assert.equal(calls.length, 4);
  now += 1;
  assert.equal(await lookup.lookup(DIARY), false);
  assert.ok(LIKED_TTL_MS > NOT_LIKED_TTL_MS);
});

test("同じ日記の同時照会は1本にまとめる", async () => {
  const { fetch, calls } = fakeFetch({ [TRILINES.like]: 1, "blue.trilinesat.like": 0 });
  const lookup = createTrilinesLikeLookup({ fetch });
  const results = await Promise.all([lookup.lookup(DIARY), lookup.lookup(DIARY)]);
  assert.deepEqual(results, [true, true]);
  assert.equal(calls.length, 2);
});

test("trilinesView は♡があるときだけ liked: true を付ける", () => {
  const record = { trilines: { lines: [{ text: "a" }, { text: "b" }, { text: "c" }] } };
  assert.equal(trilinesView(DIARY, record, true).trilines?.liked, true);
  assert.equal("liked" in trilinesView(DIARY, record, false).trilines!, false);
  assert.equal("liked" in trilinesView(DIARY, record).trilines!, false);
  assert.deepEqual(trilinesView(POST, record, true), {});
});

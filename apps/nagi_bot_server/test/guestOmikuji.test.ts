import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/unused";
const {
  GuestOmikujiComments,
  GUEST_OMIKUJI_DAILY_LIMIT,
  GUEST_OMIKUJI_FAILED_RETRY_MS,
  GUEST_OMIKUJI_MAX_QUEUE,
  parseGuestOmikujiRequest,
} = await import("../src/guestOmikuji.js");
type Result = import("@bsky-affirmative-bot/bot-brain").NagiOmikujiResult;

// ゲストのおみくじの解説（docs/hatsunagi-omikuji-records.md「ゲスト」）。LLM は呼ばない。
const input = { title: "よきかな大吉", items: ["wish", "love", "study"] };
const result = (text = "いい年になるよ") =>
  ({ commentJa: text, commentEn: "Good year", items: input.items.map((key) => ({ key, ja: "ja", en: "en" })) }) as Result;

test("初回だけ書き始め、終わったら同じ解説を返す", async () => {
  let calls = 0;
  const comments = new GuestOmikujiComments(async (given) => {
    calls += 1;
    assert.deepEqual(given, input);
    return result();
  });
  assert.deepEqual(comments.request("a", input, true), { state: "writing", started: true });
  assert.deepEqual(comments.request("a", input, true), { state: "writing", started: false });
  await comments.settled();
  // 始めてよいと言われていなくても、書いてある紙は返す。
  assert.deepEqual(comments.request("a", input, false), { state: "ready", started: false, comment: result() });
  assert.equal(calls, 1);
});

test("mayStart でなければ書き始めない", async () => {
  const comments = new GuestOmikujiComments(async () => assert.fail("generated"));
  assert.deepEqual(comments.request("a", input, false), { state: "limited", started: false });
  await comments.settled();
});

test("同時に書くのは1枚。待ちがいっぱいなら覚えずに writing を返す", async () => {
  let active = 0;
  let peak = 0;
  const comments = new GuestOmikujiComments(async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active -= 1;
    return result();
  });
  let started = 0;
  for (let i = 0; i < GUEST_OMIKUJI_MAX_QUEUE + 5; i += 1) {
    const snapshot = comments.request(`k${i}`, input, true);
    assert.equal(snapshot.state, "writing");
    if (snapshot.started) started += 1;
  }
  assert.equal(started, GUEST_OMIKUJI_MAX_QUEUE + 1);
  await comments.settled();
  assert.equal(peak, 1);
  // 断られた分も、空いたあとの呼び直しで書かれる。
  assert.equal(comments.request(`k${GUEST_OMIKUJI_MAX_QUEUE + 4}`, input, true).started, true);
  await comments.settled();
});

test("失敗は3回まで書き直し、しばらく覚えてから、また書ける", async () => {
  let now = 1_800_000_000_000;
  let calls = 0;
  const comments = new GuestOmikujiComments(
    async () => {
      calls += 1;
      throw new Error("boom");
    },
    () => now,
  );
  comments.request("a", input, true);
  await comments.settled();
  assert.equal(calls, 3);
  assert.deepEqual(comments.request("a", input, true), { state: "failed", started: false });
  now += GUEST_OMIKUJI_FAILED_RETRY_MS;
  assert.equal(comments.request("a", input, true).started, true);
  await comments.settled();
});

test("固まった生成は打ち切り、次の人を止めない", async () => {
  const comments = new GuestOmikujiComments(
    (given) => (given.title === "固まる" ? new Promise<Result>(() => {}) : Promise.resolve(result())),
    Date.now,
    5,
  );
  comments.request("a", { ...input, title: "固まる" }, true);
  comments.request("b", input, true);
  await comments.settled();
  assert.equal(comments.request("a", input, false).state, "failed");
  assert.equal(comments.request("b", input, false).state, "ready");
});

test("1日の上限に達したら新しく書かず、翌日また書ける", async () => {
  let now = 1_800_000_000_000;
  let calls = 0;
  const comments = new GuestOmikujiComments(
    async () => {
      calls += 1;
      return result();
    },
    () => now,
  );
  for (let i = 0; i < GUEST_OMIKUJI_DAILY_LIMIT; i += 1) {
    comments.request(`k${i}`, input, true);
    await comments.settled();
  }
  assert.deepEqual(comments.request("over", input, true), { state: "failed", started: false });
  assert.equal(calls, GUEST_OMIKUJI_DAILY_LIMIT);
  now += 24 * 60 * 60_000;
  assert.equal(comments.request("over", input, true).started, true);
  await comments.settled();
});

test("要求の形を確かめる", () => {
  const key = "a".repeat(64);
  assert.deepEqual(parseGuestOmikujiRequest({ key, ...input, mayStart: true }), { key, input, mayStart: true });
  assert.equal(parseGuestOmikujiRequest({ key, ...input })?.mayStart, false);
  for (const bad of [undefined, {}, { ...input, key: "x" }, { ...input, key, items: ["wish"] }, { key, items: input.items }])
    assert.equal(parseGuestOmikujiRequest(bad), undefined);
});

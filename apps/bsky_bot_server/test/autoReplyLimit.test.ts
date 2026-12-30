import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { MemoryService, botBiothythmManager } from "@bsky-affirmative-bot/clients";
import { agent } from "../src/bsky/agent.js";
import { autoReplyConfig, createAutoReplyPost, createAutoReplyQueue } from "../src/bsky/autoReply.js";
import { post } from "../src/bsky/post.js";
import { postContinuous } from "../src/bsky/postContinuous.js";
import { ReplyExpiredError } from "../src/bsky/replyRateLimiter.js";
import { ReplyRateLog, replyRateLog } from "../src/bsky/replyRateLog.js";
import { NormalReplyFeature, type NormalReplyDeps } from "../src/features/NormalReplyFeature.js";

const BOT = "did:plc:bot";
const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 30, 12, 0, 0);

/** 保留中の Promise を進める。mock の対象は setTimeout だけなので setImmediate は本物。 */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};
async function advance(ms: number, step = 1_000) {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    mock.timers.tick(step);
    await settle();
  }
}

const target = (did = "did:plc:user") => ({
  uri: `at://${did}/app.bsky.feed.post/abc`, cid: "cid",
  record: { $type: "app.bsky.feed.post" as const, text: "投稿", createdAt: new Date().toISOString() },
});

interface Sent { at: number; text: string; createdAt: string; autoReply?: boolean }
function recorder(sent: Sent[], durationMs = 0): typeof post {
  return async (record, _embed, options) => {
    if (durationMs) await new Promise((resolve) => setTimeout(resolve, durationMs));
    sent.push({ at: Date.now(), text: record.text, createdAt: record.createdAt, autoReply: options?.autoReply });
    return { uri: `at://${BOT}/app.bsky.feed.post/${sent.length}`, cid: `cid-${sent.length}` };
  };
}
const send = (text: string, impl?: typeof post) =>
  postContinuous(text, target(), undefined, undefined, undefined, impl);

function maxInAnyMinute(sent: Sent[]) {
  return Math.max(...sent.map(({ at }) => sent.filter((s) => s.at >= at && s.at < at + MINUTE).length));
}

beforeEach(() => {
  process.env.BSKY_DID = BOT;
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  delete process.env.BSKY_AUTO_REPLY_PER_MINUTE;
  delete process.env.BSKY_AUTO_REPLY_MAX_WAIT_SECONDS;
});

test("自動返信が一度に集中しても、どの1分を切り取っても5件を超えず、先着順に全部出る", async () => {
  const queue = createAutoReplyQueue(5, 10 * MINUTE);
  const sent: Sent[] = [];
  const all = Promise.all(Array.from({ length: 17 }, (_, i) =>
    send(`r${i}`, createAutoReplyPost({}, queue, recorder(sent, 3_000)))));
  await advance(5_000);
  assert.equal(sent.length, 5);
  assert.equal(queue.limiter.queued, 12);
  await advance(5 * MINUTE);
  await all;
  assert.deepEqual(sent.map((s) => s.text), Array.from({ length: 17 }, (_, i) => `r${i}`));
  assert.equal(maxInAnyMinute(sent), 5);
});

test("間をあけて届く自動返信でも、境目で5件を超えない", async () => {
  const queue = createAutoReplyQueue(5, 10 * MINUTE);
  const sent: Sent[] = [];
  for (let i = 0; i < 40; i++) {
    void send(`r${i}`, createAutoReplyPost({}, queue, recorder(sent)));
    await advance(7_000);
  }
  await advance(5 * MINUTE);
  assert.equal(sent.length, 40);
  assert.equal(maxInAnyMinute(sent), 5);
});

test("上限まで詰まっていても、上限をかけない返信はすぐ出る", async () => {
  const queue = createAutoReplyQueue(1, 10 * MINUTE);
  const sent: Sent[] = [];
  await send("auto", createAutoReplyPost({}, queue, recorder(sent)));
  void send("waiting", createAutoReplyPost({}, queue, recorder(sent)));
  for (let i = 0; i < 10; i++) await send(`talk${i}`, recorder(sent));
  assert.equal(sent.length, 11);
  assert.ok(sent.every((s) => s.at === START));
  assert.equal(sent.some((s) => s.text === "waiting"), false);
});

test("待ちが上限時間を超えた自動返信は投稿されず、再試行しても期限は延びない", async () => {
  const queue = createAutoReplyQueue(1, 10 * MINUTE);
  // 1本目が10分を超えて終わらず、枠が空かない状況を作る。
  void send("slow", createAutoReplyPost({}, queue, recorder([], 30 * MINUTE)));
  const sent: Sent[] = [];
  const event = {};
  let error: unknown;
  void send("old", createAutoReplyPost(event, queue, recorder(sent))).catch((e) => { error = e; });
  await advance(9 * MINUTE + 59_000);
  assert.equal(error, undefined);
  await advance(2_000);
  assert.ok(error instanceof ReplyExpiredError);
  assert.equal(queue.limiter.queued, 0);

  await advance(25 * MINUTE);
  await assert.rejects(send("old", createAutoReplyPost(event, queue, recorder(sent))), ReplyExpiredError);
  assert.equal(sent.length, 0);
  // 捨てた分は枠を使わない。
  await send("new", createAutoReplyPost({}, queue, recorder(sent)));
  assert.equal(sent.length, 1);
});

test("分割返信は1本ずつ上限に数え、始めた返信の続きを先に出し、作成時刻は投稿時に取り直す", async () => {
  const queue = createAutoReplyQueue(1, 30_000);
  const sent: Sent[] = [];
  const long = send("あ".repeat(500), createAutoReplyPost({}, queue, recorder(sent)));
  await settle();
  let dropped = false;
  void send("別の人", createAutoReplyPost({}, queue, recorder(sent))).catch(() => { dropped = true; });
  await advance(MINUTE);
  await long;
  assert.equal(sent.length, 2);
  // 続きは待ち時間の上限（30秒）を過ぎても捨てない。
  assert.equal(sent[1].at, START + MINUTE);
  assert.equal(sent[1].createdAt, new Date(START + MINUTE).toISOString());
  assert.equal(dropped, true);
});

test("投稿に失敗しても枠を使ったものとして数え、列は止まらない", async () => {
  const queue = createAutoReplyQueue(1, 10 * MINUTE);
  const sent: Sent[] = [];
  await assert.rejects(send("ng", createAutoReplyPost({}, queue, async () => { throw new Error("502"); })), /502/);
  void send("ok", createAutoReplyPost({}, queue, recorder(sent)));
  await settle();
  assert.equal(sent.length, 0);
  await advance(MINUTE);
  assert.equal(sent.length, 1);
});

test("上限と待ち時間は環境変数で変えられ、不正な値は既定に戻す", () => {
  mock.method(console, "warn", () => {});
  assert.deepEqual(autoReplyConfig(), { perMinute: 5, maxWaitMs: 600_000 });
  process.env.BSKY_AUTO_REPLY_PER_MINUTE = "3";
  process.env.BSKY_AUTO_REPLY_MAX_WAIT_SECONDS = "120";
  assert.deepEqual(autoReplyConfig(), { perMinute: 3, maxWaitMs: 120_000 });
  for (const bad of ["0", "-1", "abc", "1.5"]) {
    process.env.BSKY_AUTO_REPLY_PER_MINUTE = bad;
    assert.equal(autoReplyConfig().perMinute, 5);
  }
});

test("実績は終わった1分ごとに、自動返信／全体／捨てた件数の行になる", () => {
  const log = new ReplyRateLog();
  log.recordPosted(true);
  log.recordPosted(true);
  log.recordPosted(false);
  log.recordDropped();
  assert.deepEqual(log.drain({ limit: 5, queued: 2 }), []);
  mock.timers.tick(MINUTE);
  assert.deepEqual(log.drain({ limit: 5, queued: 2 }), [
    "[INFO][REPLY_RATE] minute=2026-12-30T12:00Z auto=2 total=3 dropped=1 queued=2 limit=5",
  ]);
  assert.deepEqual(log.drain({ limit: 5, queued: 2 }), []);
});

test("本番の投稿は、返信だけを自動返信と全体に分けて数える", async () => {
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    mock.method(console, "warn", () => {});
    mock.method(agent, "post", async () => ({ uri: "at://x", cid: "c" }));
    const counted = mock.method(replyRateLog, "recordPosted", () => {});
    const queue = createAutoReplyQueue(5, 10 * MINUTE);
    await send("自動", createAutoReplyPost({}, queue, post));
    await send("会話");
    await postContinuous("定期ポスト");
    assert.deepEqual(counted.mock.calls.map((c) => c.arguments[0]), [true, false]);
  } finally {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
  }
});

// --- NormalReply の振り分け ---

function setupFeature(options: { ai?: NormalReplyDeps["replyAI"]; perMinute?: number } = {}) {
  mock.method(console, "log", () => {});
  mock.method(console, "warn", () => {});
  mock.method(console, "error", () => {});
  mock.method(MemoryService, "getFollower", async () => ({ is_u18: 1 }) as any);
  mock.method(MemoryService, "getReply", async () => undefined as any);
  mock.method(MemoryService, "checkRPD", async () => true);
  mock.method(MemoryService, "addAffirmation", async () => {});
  mock.method(MemoryService, "incrementLang", async () => {});
  mock.method(MemoryService, "upsertFollowerInteraction", async () => {});
  const logUsage = mock.method(MemoryService, "logUsage", async () => {});
  mock.method(botBiothythmManager, "addAffirmation", async () => {});

  const queue = createAutoReplyQueue(options.perMinute ?? 1, 10 * MINUTE);
  const sent: Sent[] = [];
  const replyRandom = mock.fn<NormalReplyDeps["replyRandom"]>(async (_f, event, postImpl) => {
    await send((event.commit.record as any).text, postImpl);
    return null;
  });
  const replyAI = mock.fn<NormalReplyDeps["replyAI"]>(options.ai ?? (async (_f, event, _s, postImpl) => {
    await send((event.commit.record as any).text, postImpl);
    return null;
  }));
  const remember = mock.fn<NormalReplyDeps["remember"]>(async () => undefined as any);
  const feature = new NormalReplyFeature({
    remember,
    replyAI, replyRandom, post: recorder(sent),
    createAutoReplyPost: (event) => createAutoReplyPost(event, queue, recorder(sent)),
  });
  const handle = (text: string, did: string, extra: { mentionBot?: boolean; subscriber?: boolean } = {}) =>
    feature.handle({
      did,
      commit: {
        collection: "app.bsky.feed.post", rkey: text, cid: "cid",
        record: {
          text, createdAt: new Date().toISOString(), langs: ["ja"],
          ...(extra.mentionBot ? { facets: [{ index: { byteStart: 0, byteEnd: 1 }, features: [{ $type: "app.bsky.richtext.facet#mention", did: BOT }] }] } : {}),
        },
      },
    } as any, { did, handle: "h" } as any, { isSubscriber: extra.subscriber ?? false } as any);
  return { handle, sent, queue, logUsage, replyAI, replyRandom, remember };
}

test("NormalReply: 呼びかけのない投稿への返信（定型文・AI）は上限の対象、botたん宛メンションは対象外", async () => {
  const { handle, sent, queue } = setupFeature();
  await handle("auto1", "did:plc:a");
  void handle("auto-random", "did:plc:b");
  void handle("auto-ai", "did:plc:c", { subscriber: true });
  await settle();
  assert.equal(queue.limiter.queued, 2);
  await handle("mention-random", "did:plc:d", { mentionBot: true });
  await handle("mention-ai", "did:plc:e", { mentionBot: true, subscriber: true });
  assert.deepEqual(sent.map((s) => [s.text, s.autoReply]), [
    ["auto1", true], ["mention-random", undefined], ["mention-ai", undefined],
  ]);
  await advance(2 * MINUTE);
  assert.deepEqual(sent.slice(3).map((s) => [s.text, s.autoReply]), [["auto-random", true], ["auto-ai", true]]);
});

test("NormalReply: 待ちすぎて捨てた返信は、作り直さず、定型文にも切り替えず、返信済みとして記録しない", async () => {
  const { handle, sent, queue, logUsage, replyAI, replyRandom, remember } = setupFeature();
  void queue.limiter.run(() => new Promise((resolve) => setTimeout(resolve, 30 * MINUTE)));
  const waiting = handle("old", "did:plc:a", { subscriber: true });
  await advance(11 * MINUTE);
  await waiting;
  assert.equal(replyAI.mock.callCount(), 1);
  assert.equal(replyRandom.mock.callCount(), 0);
  assert.equal(logUsage.mock.callCount(), 0);
  assert.equal(remember.mock.callCount(), 0);
  assert.equal(sent.length, 0);
});

test("NormalReply: 順番待ちの返信がある人の次の投稿には、重ねて並ばない", async () => {
  const { handle, sent, replyRandom } = setupFeature();
  await handle("other", "did:plc:z");
  void handle("first", "did:plc:a");
  await settle();
  await handle("second", "did:plc:a");
  assert.equal(replyRandom.mock.callCount(), 2);
  // 呼びかけは、待っている返信があっても受ける。
  await handle("call", "did:plc:a", { mentionBot: true });
  await advance(MINUTE);
  assert.deepEqual(sent.map((s) => s.text), ["other", "call", "first"]);
});

import assert from "node:assert/strict";
import test from "node:test";
import { decideNagiReplyJob } from "@bsky-affirmative-bot/bot-runtime";
import { handleReplyFreqSkip } from "../src/NagiReplyFeature.js";
import {
  createReactionWithoutReplyQueue,
  reactWithoutReply,
  runOneNagiReactionWithoutReply,
} from "../src/nagiReactionWithoutReply.js";

const BOT = "did:plc:bot";
const USER = "did:plc:user";
const uriOf = (i: number) => `at://${USER}/app.suibari.nagi.post/r${i}`;
const topLevel = { $type: "app.suibari.nagi.post", text: "きょうはいい天気" };

/** onNagiPost と同じ順で、判定 → 見送りの後始末を回す。 */
async function simulate(freq: number, uri: string, removed = false) {
  const reactions: string[] = [];
  const gifts: string[] = [];
  const decision = decideNagiReplyJob(topLevel, USER, BOT, true, { sourceUri: uri, freq });
  if (!decision.enqueue && decision.reason === "freq") {
    await handleReplyFreqSkip(
      { uri, cid: "bafy", authorDid: USER, record: topLevel },
      {
        isRemoved: async () => removed,
        offerReaction: (post) => {
          reactions.push(post.uri);
          return true;
        },
        offerGift: async (post) => {
          gifts.push(post.uri);
          return true;
        },
      },
    );
  }
  return { textReply: decision.enqueue, reactions, gifts };
}

test("返信確率0%: 文章の返信は積まないが、絵文字は付ける", async () => {
  for (let i = 0; i < 20; i++) {
    const result = await simulate(0, uriOf(i));
    assert.equal(result.textReply, false);
    assert.deepEqual(result.reactions, [uriOf(i)]);
  }
});

test("返信確率0%でも、贈り物の判定機会は残る（#284 の扱いのまま）", async () => {
  const result = await simulate(0, uriOf(1));
  assert.deepEqual(result.gifts, [uriOf(1)]);
});

test("返信確率50%: 文章の返信は確率どおりに減り、絵文字は全件に付く", async () => {
  const n = 400;
  let replied = 0;
  let reacted = 0;
  for (let i = 0; i < n; i++) {
    const result = await simulate(50, uriOf(i));
    if (result.textReply) {
      // 返信ジョブを積んだ投稿は、返信ワーカーが返信の前に絵文字を付ける。
      replied += 1;
      reacted += 1;
      assert.deepEqual(result.reactions, []);
    } else {
      reacted += result.reactions.length;
    }
  }
  assert.equal(reacted, n);
  assert.ok(Math.abs(replied / n - 0.5) < 0.1, `replied=${replied}`);
});

test("返信確率100%: 見送りは起きず、絵文字は返信ワーカー側で付く", async () => {
  for (let i = 0; i < 20; i++) {
    const result = await simulate(100, uriOf(i));
    assert.equal(result.textReply, true);
    assert.deepEqual(result.reactions, []);
  }
});

test("モデレーションで落ちた投稿には、見送っても絵文字・贈り物を回さない", async () => {
  const result = await simulate(0, uriOf(1), true);
  assert.deepEqual(result.reactions, []);
  assert.deepEqual(result.gifts, []);
});

test("リアクションキュー: 積んだ順に1件ずつ取り出す（自前では回らない）", async () => {
  const queue = createReactionWithoutReplyQueue();
  for (let i = 0; i < 3; i++)
    assert.equal(queue.enqueue({ uri: uriOf(i), authorDid: USER, record: topLevel }), true);
  assert.equal(queue.size(), 3);
  assert.equal(queue.take()?.uri, uriOf(0));
  assert.equal(queue.take()?.uri, uriOf(1));
  assert.equal(queue.take()?.uri, uriOf(2));
  assert.equal(queue.take(), undefined);
});

test("リアクションキュー: 上限を超えた分・返信・積み済みは積まない", () => {
  const queue = createReactionWithoutReplyQueue({ limit: 2 });
  const post = (i: number) => ({ uri: uriOf(i), authorDid: USER, record: topLevel });
  assert.equal(queue.enqueue(post(0)), true);
  assert.equal(queue.enqueue(post(0)), false);
  assert.equal(queue.enqueue(post(1)), true);
  assert.equal(queue.enqueue(post(2)), false);
  assert.equal(
    queue.enqueue({ uri: uriOf(3), authorDid: USER, record: { ...topLevel, reply: {} } }),
    false,
  );
});

test("リアクションキュー: 返信が詰まって古くなった分は付けずに捨てる", () => {
  let clock = 0;
  const queue = createReactionWithoutReplyQueue({ maxAgeMs: 1000, now: () => clock });
  queue.enqueue({ uri: uriOf(0), authorDid: USER, record: topLevel });
  clock = 500;
  queue.enqueue({ uri: uriOf(1), authorDid: USER, record: topLevel });
  clock = 1200;
  assert.equal(queue.take()?.uri, uriOf(1));
  assert.equal(queue.take(), undefined);
});

test("tick から1件ずつ付ける。空なら何もしない", async () => {
  const queue = createReactionWithoutReplyQueue();
  const reacted: string[] = [];
  const react = async (post: { uri: string }) => {
    reacted.push(post.uri);
  };
  assert.equal(await runOneNagiReactionWithoutReply(queue, react), false);
  queue.enqueue({ uri: uriOf(0), authorDid: USER, record: topLevel });
  queue.enqueue({ uri: uriOf(1), authorDid: USER, record: topLevel });
  assert.equal(await runOneNagiReactionWithoutReply(queue, react), true);
  assert.deepEqual(reacted, [uriOf(0)]);
});

test("初投稿ならようこそ絵文字で付け、失敗しても投げない", async () => {
  const calls: Array<[string, boolean]> = [];
  await reactWithoutReply(
    { uri: uriOf(0), authorDid: USER, record: topLevel },
    { welcome: async () => true, react: async (uri, welcome) => calls.push([uri, welcome]) },
  );
  assert.deepEqual(calls, [[uriOf(0), true]]);
  await reactWithoutReply(
    { uri: uriOf(1), authorDid: USER, record: topLevel },
    {
      welcome: async () => false,
      react: async () => {
        throw new Error("boom");
      },
    },
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import { decideNagiReplyJob } from "@bsky-affirmative-bot/bot-runtime";
import { handleReplyFreqSkip } from "../src/NagiReplyFeature.js";
import { createReactionWithoutReplyQueue } from "../src/nagiReactionWithoutReply.js";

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

test("リアクションキュー: 1本ずつ順に回し、失敗しても後ろは止めない", async () => {
  const order: string[] = [];
  let running = 0;
  let maxRunning = 0;
  const errors: string[] = [];
  const queue = createReactionWithoutReplyQueue({
    react: async (post) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      if (post.uri === uriOf(1)) throw new Error("boom");
      order.push(post.uri);
    },
    onError: (_error, post) => errors.push(post.uri),
  });
  for (let i = 0; i < 3; i++)
    assert.equal(queue.enqueue({ uri: uriOf(i), authorDid: USER, record: topLevel }), true);
  await queue.idle();
  assert.equal(maxRunning, 1);
  assert.deepEqual(order, [uriOf(0), uriOf(2)]);
  assert.deepEqual(errors, [uriOf(1)]);
});

test("リアクションキュー: 上限を超えた分と返信は積まない", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const queue = createReactionWithoutReplyQueue({ react: () => gate, limit: 2 });
  const post = (i: number) => ({ uri: uriOf(i), authorDid: USER, record: topLevel });
  assert.equal(queue.enqueue(post(0)), true);
  assert.equal(queue.enqueue(post(1)), true);
  assert.equal(queue.enqueue(post(2)), false);
  assert.equal(
    queue.enqueue({ uri: uriOf(3), authorDid: USER, record: { ...topLevel, reply: {} } }),
    false,
  );
  release();
  await queue.idle();
  assert.equal(queue.enqueue(post(4)), true);
  await queue.idle();
});

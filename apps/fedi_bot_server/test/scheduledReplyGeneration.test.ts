import assert from "node:assert/strict";
import test from "node:test";
import { answerFediQuestion, replyToFediScheduledPost } from "../src/scheduledReplyGeneration.js";

const userinfo = {
  follower: { did: "misskey.io:alice", handle: "alice", displayName: "アリス" },
  langStr: "日本語",
  posts: ["猫派です"],
} as any;

test("質問への返答はバッジ無しで生成を頼む", async () => {
  const calls: unknown[] = [];
  const reply = await answerFediQuestion(userinfo, "犬派？猫派？", {
    generate: async (_userinfo, _theme, options) => {
      calls.push(options);
      return { reply: "猫派なんだね、すてき！", summary_ja: "猫派", summary_en: "Cat Lover" };
    },
  });
  assert.equal(reply, "猫派なんだね、すてき！");
  assert.deepEqual(calls, [{ badge: false }]);
});

test("材料に無い URL を含む返答は作り直し、尽きたら返さない", async () => {
  let calls = 0;
  const reply = await answerFediQuestion(userinfo, "犬派？猫派？", {
    generate: async () => {
      calls += 1;
      return { reply: "詳しくは https://bsky.app/profile/labeler.bot-tan.com を見てね", summary_ja: "猫派", summary_en: "Cat Lover" };
    },
  });
  assert.equal(reply, undefined);
  assert.equal(calls, 3);
});

test("気まぐれへの返答は空なら返さない", async () => {
  assert.equal(await replyToFediScheduledPost(userinfo, { text: "x" }, { generate: async () => "" }), undefined);
  assert.equal(await replyToFediScheduledPost(userinfo, { text: "x" }, { generate: async () => "ありがとう！" }), "ありがとう！");
});

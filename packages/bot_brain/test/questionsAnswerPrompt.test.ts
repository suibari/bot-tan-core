import assert from "node:assert/strict";
import test from "node:test";
import { buildQuestionsAnswerPrompt } from "../src/ai/generateQuestionsAnswer.js";

const userinfo = {
  follower: { did: "misskey.io:alice", handle: "alice", displayName: "アリス" },
  langStr: "日本語",
  posts: ["猫派です"],
} as any;

test("既定（Bluesky）はバッジとラベラーの案内を含む", () => {
  const prompt = buildQuestionsAnswerPrompt(userinfo, "犬派？猫派？");
  assert.match(prompt, /labeler\.bot-tan\.com/);
  assert.match(prompt, /朝トークバッジ/);
});

test("badge: false ではバッジもラベラーの URL も出さない", () => {
  const prompt = buildQuestionsAnswerPrompt(userinfo, "犬派？猫派？", { badge: false });
  assert.doesNotMatch(prompt, /labeler|bsky\.app|バッジ/);
  assert.match(prompt, /summary_ja/);
  // ユーザーの回答は残る
  assert.match(prompt, /猫派です/);
});

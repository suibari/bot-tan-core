import assert from "node:assert/strict";
import test from "node:test";
import {
  detectFeatureIntentsByKeyword,
  featureIntentCandidates,
  resolveFeatureIntents,
} from "../src/featureIntent.js";

const fediInput = (text: string) => ({
  text,
  isReplyOrMentionToMe: true,
  isCommunityMember: false,
  allowedIntents: ["reply_frequency"] as const,
});

test("allowedIntents: 許可していない機能は候補にもトリガーワード判定にも出ない", () => {
  assert.deepEqual(featureIntentCandidates(fediInput("占って！")), ["reply_frequency"]);
  assert.deepEqual([...detectFeatureIntentsByKeyword(fediInput("占って！")).intents], []);
  assert.deepEqual([...detectFeatureIntentsByKeyword(fediInput("freq30")).intents], ["reply_frequency"]);
});

test("allowedIntents: 呼ばれていなければ候補が空で LLM を呼ばない", async () => {
  let calls = 0;
  const result = await resolveFeatureIntents(
    { ...fediInput("今日は占いの本を読んだ"), isReplyOrMentionToMe: false },
    {
      detector: "llm",
      isOllamaConfigured: () => true,
      classify: async () => {
        calls += 1;
        return { feature: "none" };
      },
    },
  );
  assert.equal(calls, 0);
  assert.equal(result.intents.size, 0);
});

test("allowedIntents: 未指定なら従来どおり全機能が対象", () => {
  const candidates = featureIntentCandidates({
    text: "占って！",
    isReplyOrMentionToMe: true,
    isCommunityMember: false,
  });
  assert.ok(candidates.includes("fortune"));
});

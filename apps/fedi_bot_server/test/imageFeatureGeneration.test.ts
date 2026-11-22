import assert from "node:assert/strict";
import test from "node:test";
import { createAnalysisImage, isTitleUsable } from "../src/imageFeatureGeneration.js";

const userinfo = {
  follower: { did: "misskey.io:alice", handle: "alice", displayName: "アリス" },
  langStr: "日本語",
  posts: ["ケーキを焼いた"],
} as any;

test("性格分析は本文が空なら作り直し、尽きたら投げる", async () => {
  let calls = 0;
  await assert.rejects(
    createAnalysisImage(userinfo, {
      generate: async () => {
        calls += 1;
        return { analysis: " ", title_ja: "a", title_en: "b" };
      },
      render: async () => Buffer.from("png"),
    }),
    /empty/,
  );
  assert.equal(calls, 3);

  const backgrounds: string[] = [];
  const result = await createAnalysisImage(userinfo, {
    generate: async () => ({ analysis: "やさしい", title_ja: "癒やし", title_en: "Healer" }),
    render: async (_text, background) => {
      backgrounds.push(background!);
      return Buffer.from("png");
    },
  });
  assert.equal(result.titleJa, "癒やし");
  assert.deepEqual(backgrounds, ["./img/bot-tan-analyze.png"]);
});

test("材料に無い URL を含む称号は使わない", () => {
  assert.equal(isTitleUsable("癒やしの哲学者", userinfo), true);
  assert.equal(isTitleUsable("https://example.com の人", userinfo), false);
});

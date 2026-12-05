import assert from "node:assert/strict";
import { test } from "node:test";
import { buildWrappedReviewMaterial } from "../src/ai/generateWrappedReview.js";

test("保存済みの総評の材料からも気分・時間帯を送らない", () => {
  const storedInput = {
    displayName: "テスト利用者",
    year: 2026,
    japanese: true,
    months: [{ month: "2026-12", excerpts: ["公園を散歩した"], moodWord: "本人限定の気分" }],
    words: ["公園"],
    emojis: ["🌳"],
    peakTime: "本人限定の時間帯",
    brief: true,
  };
  const material = buildWrappedReviewMaterial(storedInput);
  assert.match(material, /公園を散歩した/);
  assert.doesNotMatch(material, /本人限定/);
});

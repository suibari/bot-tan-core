import assert from "node:assert/strict";
import { test } from "node:test";
import { formatPositivityScoreLog, SUPER_POSITIVE_SCORE_THRESHOLD } from "../src/util/badgeUtil.js";

const line = (surface: string, score: string) =>
  `[INFO][POSITIVITY_SCORE] surface=${surface} score=${score} threshold=${SUPER_POSITIVE_SCORE_THRESHOLD}`;

test("経路と点数を1行にする。点数は判定に使う値のまま丸めない", () => {
  assert.equal(formatPositivityScoreLog("bsky", 88), line("bsky", "88"));
  assert.equal(formatPositivityScoreLog("nagi", 0), line("nagi", "0"));
  assert.equal(formatPositivityScoreLog("bsky", 94.6), line("bsky", "94.6"));
});

test("モデルが文字列で返した点数も、判定と同じく数として扱う", () => {
  assert.equal(formatPositivityScoreLog("bsky", "96"), line("bsky", "96"));
});

test("点数として読めない値は none にし、中身をログに出さない", () => {
  for (const score of [undefined, null, "", " ", "とても前向き\ndid:plc:example", Number.NaN, {}, [88]]) {
    assert.equal(formatPositivityScoreLog("bsky", score), line("bsky", "none"));
  }
});

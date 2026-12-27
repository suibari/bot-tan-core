import assert from "node:assert/strict";
import test from "node:test";
import {
  creativeTextCue,
  isCreativeCategory,
  isHeavyDisclosure,
  parseImageCategory,
} from "../src/ai/homeDigestSignals.js";

// 例文は合成。利用者の投稿を写さない。
test("創作物の語: 強い語はそれだけで当たる", () => {
  assert.equal(creativeTextCue("新しいイラストを描いた"), true);
  assert.equal(creativeTextCue("らくがき"), true);
  assert.equal(creativeTextCue("pixel art wip"), true);
});

test("創作物の語: 絵文字・絵本は絵として扱わない", () => {
  assert.equal(creativeTextCue("新しい絵文字を追加"), false);
  assert.equal(creativeTextCue("絵本を読んだ"), false);
});

test("創作物の語: 弱い語は日常の語で打ち消す", () => {
  assert.equal(creativeTextCue("プラモが完成した"), true);
  assert.equal(creativeTextCue("ケーキ作った"), false);
  assert.equal(creativeTextCue("今日の空の写真"), false);
});

test("画像の種類は知っている値だけを受け付ける", () => {
  assert.equal(parseImageCategory('{"category":"illustration"}'), "illustration");
  assert.equal(parseImageCategory('{"category":"painting"}'), null);
  assert.equal(parseImageCategory("illustration"), null);
  assert.equal(isCreativeCategory("pixel_art"), true);
  assert.equal(isCreativeCategory("screenshot_game"), false);
  assert.equal(isCreativeCategory("photo_sky_landscape"), false);
});

test("重い開示: つらい話と健康情報に当たり、ふつうの話には当たらない", () => {
  assert.equal(isHeavyDisclosure("もう死にたい"), true);
  assert.equal(isHeavyDisclosure("今日はいい天気で散歩した"), false);
});

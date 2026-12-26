import assert from "node:assert/strict";
import test from "node:test";
import {
  BOT_ANALYSIS_BRIEF_EN,
  BOT_VOICE_BRIEF_EN,
  SYSTEM_INSTRUCTION,
} from "../src/config/index.js";

// チャンネルはハッシュタグへ統合して廃止した（#113）。キャラクター設定に残すと、
// botたんが無い機能の話をする（#429）。
test("キャラクター設定にチャンネル前提の記述を残さない", () => {
  for (const text of [SYSTEM_INSTRUCTION, BOT_VOICE_BRIEF_EN, BOT_ANALYSIS_BRIEF_EN]) {
    assert.doesNotMatch(text, /チャンネル|\bchannels?\b/i);
  }
  assert.match(SYSTEM_INSTRUCTION, /毎晩みんなの日記を書いたりして過ごしています。/);
});

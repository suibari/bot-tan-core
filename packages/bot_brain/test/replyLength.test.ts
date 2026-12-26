import assert from "node:assert/strict";
import test from "node:test";
import type { UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";
import { buildAffirmativeInstructions } from "../src/ai/generateAffirmativeWord.js";
import { buildConversationPrompt } from "../src/ai/conversation.js";
import { countSentences, limitReplyLength, splitSentences } from "../src/ai/replyLength.js";

const LONG_POST =
  "新しいプロジェクトのリーダーを任された。正直不安のほうが大きいけど、チームのみんなが頼りになる人たちなので、自分は調整役に徹しようと思う。";

const userinfo = (overrides: Partial<UserInfoGemini> = {}, langStr: "日本語" | "English" = "日本語") =>
  ({
    follower: { did: "did:plc:test", handle: "test.example", displayName: "すいばり" },
    posts: [LONG_POST],
    langStr,
    ...overrides,
  }) as UserInfoGemini;

test("文末記号の後ろの絵文字・閉じ括弧・空白は前の文に含める", () => {
  assert.deepEqual(splitSentences("すごい！✨ 「やったね」と思った。次も楽しみ"), [
    "すごい！✨ ",
    "「やったね」と思った。",
    "次も楽しみ",
  ]);
  assert.equal(countSentences("ほんと！？すごいね。"), 2);
  assert.equal(countSentences("えっと…どうしよう。"), 1);
  assert.equal(countSentences("Version 1.5 is out. Nice!"), 2);
});

test("上限の文数を超えた分だけ文の切れ目で落とし、long と未指定は切らない", () => {
  const text = "ひとつめ。ふたつめ！✨みっつめ？よっつめ。";
  assert.equal(limitReplyLength(text, "short"), "ひとつめ。ふたつめ！✨");
  assert.equal(limitReplyLength(text, "normal"), "ひとつめ。ふたつめ！✨みっつめ？");
  assert.equal(limitReplyLength(text, "long"), text);
  assert.equal(limitReplyLength(text, undefined), text);
  assert.equal(limitReplyLength("ひとつめ。ふたつめ。", "short"), "ひとつめ。ふたつめ。");
});

test("肯定返信の文量スタイルを長さの設定で置き換える", async () => {
  assert.match(await buildAffirmativeInstructions(userinfo({ replyLength: "short" })), /必ず1〜2文で短く/);
  assert.match(await buildAffirmativeInstructions(userinfo({ replyLength: "normal" })), /必ず2〜3文で返して/);
  const long = await buildAffirmativeInstructions(userinfo({ replyLength: "long" }));
  assert.equal(long, await buildAffirmativeInstructions(userinfo()));
  assert.match(
    await buildAffirmativeInstructions(userinfo({ replyLength: "short" }, "English")),
    /Always reply in 1–2 sentences/,
  );
});

test("3行日記と短い投稿の「ふつう」には長さの設定を効かせない", async () => {
  const diary = { trilinesDiary: ["a", "b", "c"], posts: ["a\nb\nc"] };
  assert.equal(
    await buildAffirmativeInstructions(userinfo({ ...diary, replyLength: "short" })),
    await buildAffirmativeInstructions(userinfo(diary)),
  );
  const short = { posts: ["カレー作った"] };
  assert.equal(
    await buildAffirmativeInstructions(userinfo({ ...short, replyLength: "normal" })),
    await buildAffirmativeInstructions(userinfo(short)),
  );
  assert.match(await buildAffirmativeInstructions(userinfo({ ...short, replyLength: "short" })), /必ず1〜2文で短く/);
});

test("会話返信の長さの行を設定で置き換える", () => {
  assert.match(buildConversationPrompt(userinfo()), /原則2〜4文、300文字以内/);
  assert.match(buildConversationPrompt(userinfo({ replyLength: "long" })), /原則2〜4文、300文字以内/);
  const normal = buildConversationPrompt(userinfo({ replyLength: "normal" }));
  assert.match(normal, /必ず2〜3文で簡潔に/);
  assert.doesNotMatch(normal, /原則2〜4文/);
  assert.match(buildConversationPrompt(userinfo({ replyLength: "short" }, "English")), /Always reply in 1–2 sentences/);
});

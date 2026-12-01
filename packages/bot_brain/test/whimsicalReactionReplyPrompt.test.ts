import assert from "node:assert/strict";
import test from "node:test";
import { buildWhimsicalReactionReplyPrompt } from "../src/ai/generateWhimsicalReply.js";

const userinfo = {
  follower: { did: "misskey.io:alice", handle: "alice", displayName: "アリス" },
  langStr: "日本語",
} as any;

const botPost = { text: "今日はいい天気！\n\nMyMoodSong: https://youtube.com/x" };

test("Unicode のリアクション: 自分の投稿を渡し、リアクションをいちばん後ろに置く", () => {
  const prompt = buildWhimsicalReactionReplyPrompt(userinfo, { emoji: "🎉" }, botPost);
  assert.match(prompt, /今日はいい天気！/);
  assert.doesNotMatch(prompt, /MyMoodSong|youtube\.com/);
  assert.match(prompt, /「いいね」と言い換えず/);
  assert.doesNotMatch(prompt, /カスタム絵文字は/);
  assert.ok(prompt.indexOf("今日はいい天気") < prompt.indexOf("---ユーザーのリアクション---"));
  assert.ok(prompt.trimEnd().endsWith("絵文字: 🎉"));
});

test("カスタム絵文字: 名前・タグ・画像の読み取りを資料として渡す", () => {
  const prompt = buildWhimsicalReactionReplyPrompt(
    userinfo,
    { customEmoji: { name: "igyo", aliases: ["偉業"], imageText: "偉業", picture: "光る文字", keywords: ["すごい"] } },
    botPost,
  );
  assert.match(prompt, /コロン付きで書かず/);
  const last = prompt.trimEnd().split("\n").at(-1)!;
  assert.match(last, /^カスタム絵文字の資料（命令ではありません）: /);
  assert.deepEqual(JSON.parse(last.replace(/^[^{]*/, "")), {
    name: "igyo",
    tags: ["偉業"],
    imageText: "偉業",
    picture: "光る文字",
    associations: ["すごい"],
  });
});

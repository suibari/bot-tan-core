import assert from "node:assert/strict";
import test from "node:test";
import type { Content } from "@google/genai";
import { careContextTexts } from "../src/ai/careGuard.js";
import { buildConversationPrompt, buildConversationPromptParts, conversation } from "../src/ai/conversation.js";
import { buildThreadHistory, markThreadStart, splitConversationHistory } from "../src/ai/conversationThread.js";
import { asksForNoPraise } from "../src/ai/factRules.js";

const user = (text: string): Content => ({ role: "user", parts: [{ text }] });
const model = (text: string): Content => ({ role: "model", parts: [{ text }] });
const texts = (turns: Content[]) => turns.map((turn) => (turn.parts ?? []).map((part) => part.text).join(""));
const follower = { did: "did:plc:test", handle: "test.example", displayName: "テスト" };

test("スレッドと同じ発言は共有履歴から除き、スレッドを最後に置く", () => {
  const thread = [user("20戦で1位11回だった"), model("1位率55%だね！")];
  const shared = [user("パンを焼いた"), model("いい香りだね"), ...thread, user("お部屋きたよ"), model("いらっしゃい")];
  const split = splitConversationHistory({ history: shared, threadHistory: thread });
  assert.deepEqual(texts(split.earlier), ["パンを焼いた", "いい香りだね", "お部屋きたよ", "いらっしゃい"]);
  assert.deepEqual(split.thread, thread);
});

test("別の会話にある同じ言葉は消さず、順序の合う新しい側だけを除く", () => {
  const shared = [user("ありがとう"), model("どういたしまして"), user("散歩した"), model("いいね"), user("ありがとう"), model("うん！")];
  const thread = [user("散歩した"), model("いいね"), user("ありがとう"), model("うん！")];
  const split = splitConversationHistory({ history: shared, threadHistory: thread });
  assert.deepEqual(texts(split.earlier), ["ありがとう", "どういたしまして"]);
});

test("分割して投稿した長い返信も、履歴の分割前の本文と重ねない", () => {
  const first = "あ".repeat(150) + "い".repeat(149);
  const second = "う".repeat(80);
  const split = splitConversationHistory({
    history: [user("長い話をして"), model(first + second)],
    threadHistory: [user("長い話をして"), model(first), model(second)],
  });
  assert.deepEqual(split.earlier, []);
});

test("履歴が上限を超えても、今のスレッドは残り、合計は100ターンまで", () => {
  const shared = Array.from({ length: 60 }, (_, i) => [user(`u${i}`), model(`m${i}`)]).flat();
  const thread = [user("スレッドの話"), model("スレッドの返事"), user("続き")];
  const { earlier, thread: kept } = splitConversationHistory({ history: shared, threadHistory: thread });
  assert.deepEqual(kept, thread);
  assert.ok(earlier.length + kept.length <= 100);
  assert.equal(earlier[0].role, "user");
  assert.equal(texts(earlier).at(-1), "m59");
});

test("スレッドが無ければ、これまでどおり共有履歴だけを使う", () => {
  const shared = [user("a"), model("b"), user("返事の無い発言")];
  assert.deepEqual(splitConversationHistory({ history: shared }), { earlier: shared.slice(0, 2), thread: [] });
  assert.doesNotMatch(buildConversationPrompt({ follower, posts: ["a"], langStr: "日本語" }), /いまのスレッド/);
});

test("祖先の投稿を話し手ごとのターンにし、第三者の投稿は本人の発言と区別する", () => {
  const turns = buildThreadHistory(
    [{ did: "bot", text: "定期の投稿" }, { did: "me", text: "返信" }, { did: "other", text: "入院した" }, { did: "me", text: " " }],
    { authorDid: "me", botDid: "bot" },
  );
  assert.deepEqual(turns.map((turn) => turn.role), ["model", "user", "user"]);
  assert.deepEqual(texts(turns), ["定期の投稿", "返信", "（ほかの人の投稿）入院した"]);
  // 第三者のつらい話を、本人のつらい文脈として扱わない。本人の発言は見る。
  assert.deepEqual(careContextTexts({ follower, posts: ["見て"], threadHistory: turns }), ["見て", "返信"]);
});

test("送るときだけスレッドの始まりに印を付け、model から始まるスレッドでも user から始める", () => {
  const thread = [user("話"), model("返事")];
  assert.match(texts(markThreadStart(thread, true))[0], /^【ここから、いまのスレッド】\n話$/);
  assert.deepEqual(texts(thread), ["話", "返事"]);
  const fromBot = markThreadStart([model("定期の投稿")], false);
  assert.deepEqual(fromBot.map((turn) => turn.role), ["user", "model"]);
  assert.deepEqual(markThreadStart([], true), []);
});

test("事実の質問の決まりとスレッドの優先は日英の両方に入り、メッセージより前に置く", () => {
  const threadHistory = [user("結果"), model("返信先の発言")];
  const ja = buildConversationPromptParts({ follower, posts: ["平均は？"], langStr: "日本語", threadHistory });
  const en = buildConversationPromptParts({ follower, posts: ["average?"], langStr: "English", threadHistory });
  for (const pattern of [/# いまのスレッドを優先する/, /正確に答えること/, /はっきりした数字は分からない/, /全肯定抜きで/, /いつもどおり全肯定で/])
    assert.match(ja.instructions, pattern);
  for (const pattern of [/# Put the current thread first/, /accuracy comes before affirmation/, /you don't know the exact number/, /no cheerleading/, /as affirming as always/])
    assert.match(en.instructions, pattern);
  assert.match(ja.message, /返信先（あなたの発言）: 返信先の発言\nユーザ名: テスト\nメッセージ: 平均は？\n$/);
  assert.match(en.message, /replying to: 返信先の発言\nUsername: テスト\nMessage: average\?\n$/);
});

test("メッセージの後ろに置くのは、予定の結果を聞く1行だけ", () => {
  const occurredAt = new Date(Date.now() - 3 * 86_400_000);
  for (const langStr of ["日本語", "English"] as const) {
    const { message } = buildConversationPromptParts({
      follower, posts: ["POST"], langStr,
      notableMemory: { content: "MEMORY", occurredAt }, followUp: { text: "PLAN", occurredAt },
    } as any);
    assert.ok(message.indexOf("MEMORY") < message.indexOf("POST"));
    assert.ok(message.indexOf("POST") < message.indexOf("PLAN"));
  }
});

test("褒め言葉なしの指定を見分ける", () => {
  for (const text of ["全肯定目線抜きで、どうなのかな", "全肯定目線は抜きで教えて", "お世辞なしで言うと？", "褒めないで評価して", "厳しめに見てほしい",
    "No cheerleading please", "without the flattery, how is it?", "Don't sugarcoat it", "skip the praise"])
    assert.ok(asksForNoPraise([text]), text);
  for (const text of ["お世辞じゃなくて本当にうれしい", "全肯定なしでは生きられない", "辛口カレー食べた", "きょうは誰も褒めてくれなかった",
    "正直に言うと疲れた", "I got no praise at work today", "平均はいくつ？", undefined])
    assert.ok(!asksForNoPraise([text]), String(text));
});

test("褒め言葉なしの条件は、頼まれたときとその続きにだけ付く", () => {
  const prompt = (post: string, threadHistory?: Content[]) =>
    buildConversationPrompt({ follower, posts: [post], langStr: "日本語", threadHistory });
  assert.match(prompt("お世辞なしでどう？"), /【今回の返事の条件】/);
  assert.match(prompt("じゃあ三人だと？", [user("お世辞なしでどう？"), model("25%だよ")]), /【今回の返事の条件】/);
  assert.doesNotMatch(prompt("5km走れた！"), /【今回の返事の条件】/);
});

test("送信では共有履歴→印つきスレッド→指示→メッセージの順になり、保存する履歴に印が残らない", async (t) => {
  process.env.AI_TEXT_PROVIDER = "ollama";
  process.env.OLLAMA_BASE_URL = "http://ollama.test/v1";
  let sent: any;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body));
    return Response.json({ message: { content: JSON.stringify({ factMemo: "1÷4=25%", reply: "平均は25%だよ", unknownTerms: [] }) }, done_reason: "stop" });
  });
  const thread = [user("20戦で1位11回"), model("1位率55%だね")];
  const result = await conversation({
    follower, posts: ["平均はいくつ？"], langStr: "日本語",
    history: [user("パンを焼いた"), model("いい香りだね"), ...thread], threadHistory: thread,
  });
  assert.equal("num_ctx" in sent.options, false);
  // 考えを書く欄は返事より先に書かせ、返事にも保存する履歴にも出さない。
  assert.equal(Object.keys(sent.format.properties)[0], "factMemo");
  assert.ok(sent.format.required.includes("reply"));
  assert.doesNotMatch(JSON.stringify(result), /1÷4/);
  const messages = sent.messages.filter((message: any) => message.role !== "system");
  assert.deepEqual(messages.slice(0, 4).map((message: any) => message.content),
    ["パンを焼いた", "いい香りだね", "【ここから、いまのスレッド】\n20戦で1位11回", "1位率55%だね"]);
  assert.equal(messages.length, 5);
  // 調べた材料が無いときの注意書きも含めて、メッセージより後ろには何も置かない。
  assert.ok(messages[4].content.includes("No outside facts"));
  assert.ok(messages[4].content.endsWith("メッセージ: 平均はいくつ？\n"));
  assert.equal(result.text_bot, "平均は25%だよ");
  assert.equal(result.new_history.length, 6);
  assert.deepEqual(texts(result.new_history.slice(0, 4)), ["パンを焼いた", "いい香りだね", "20戦で1位11回", "1位率55%だね"]);
  assert.doesNotMatch(JSON.stringify(result.new_history), /ここから、いまのスレッド/);
});

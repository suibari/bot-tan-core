import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanName,
  digestSummarySentence,
  endingOf,
  mechanicalProblems,
  missingEvidence,
  quotable,
  summarizeDigestItem,
  timePhrase,
  withoutEnding,
  type DigestSummaryInput,
} from "../src/ai/homeDigestSummary.js";

// 人物と本文はすべて合成。
const NOW = new Date("2026-12-24T08:30:00.000Z"); // 日本時間 17:30
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000);
const one = (text: string, extra: Partial<DigestSummaryInput["posts"][number]> = {}, heavy = false): DigestSummaryInput => ({
  authorName: "テスト",
  heavy,
  posts: [{ text, at: hoursAgo(3), links: [], images: 0, ...extra }],
});

test("時刻は日本時間で、さっき・今日・昨日・おとといと幅で言う", () => {
  assert.equal(timePhrase(hoursAgo(0.5), hoursAgo(0.2), NOW), "さっき");
  assert.equal(timePhrase(hoursAgo(9), hoursAgo(9), NOW), "今朝"); // 8:30
  assert.equal(timePhrase(hoursAgo(5), hoursAgo(5), NOW), "今日のお昼"); // 12:30
  assert.equal(timePhrase(hoursAgo(20), hoursAgo(20), NOW), "昨日の夜"); // 21:30
  assert.equal(timePhrase(hoursAgo(53), hoursAgo(50), NOW), "おとといのお昼から午後にかけて");
  assert.equal(timePhrase(hoursAgo(80), hoursAgo(80), NOW), "3日前");
});

test("名前の飾りを外し、時刻と名前は表示のたびに付け直す", () => {
  assert.equal(cleanName("🎼ベロ"), "ベロ");
  assert.equal(cleanName("にゃんこ＠Nagi垢"), "にゃんこ");
  assert.equal(cleanName("🌸"), "🌸");
  assert.equal(
    digestSummarySentence({ body: "が「おわった」って言ってたよ！" }, { authorName: "🎼ベロ", start: hoursAgo(0.5), end: hoursAgo(0.5), now: NOW }),
    "さっき、ベロさんが「おわった」って言ってたよ！",
  );
});

test("伝聞の言い方を見分け、中身だけを取り出す", () => {
  assert.equal(endingOf("…を食べたんだって！"), "だって");
  assert.equal(endingOf("…を食べたんだってよ！"), "だって");
  assert.equal(endingOf("…のお知らせを貼ってたよ！"), "貼ってた");
  assert.equal(endingOf("…を食べた。"), null);
  assert.equal(withoutEnding("は鎌倉に行ったって言ってたよ！"), "鎌倉に行った");
});

test("短い1文はそのまま引用する。重い話・リンク・返信・2文以上は引用しない", () => {
  assert.equal(quotable(one("今日の課題おわり")), "今日の課題おわり");
  assert.equal(quotable(one("今日の課題おわり", {}, true)), null);
  assert.equal(quotable(one("これ見て", { links: [{ title: "t", host: "example.com" }] })), null);
  assert.equal(quotable(one("それな", { parentText: "寒いね" })), null);
  assert.equal(quotable(one("寒い。でも元気")), null);
});

test("機械の確かめ：時刻・名前・語尾・理由のつなぎ・投稿に無い語", () => {
  const input = one("今日は鎌倉駅を出て長谷寺まで歩いてきた。帰りは江ノ電");
  const prefix = "今日の午後、テストさん";
  assert.deepEqual(
    mechanicalProblems(`${prefix}は鎌倉駅を出て長谷寺まで歩いて、帰りは江ノ電だったって言ってたよ！`, input, prefix, []),
    [],
  );
  const bad = mechanicalProblems(`${prefix}は疲れたから鎌倉駅でタクシーに乗ったよ！`, input, prefix, []);
  assert.ok(bad.some((p) => p.includes("理由のつなぎ")));
  assert.ok(bad.some((p) => p.includes("投稿に無い語 タクシー")));
  assert.ok(bad.some((p) => p.includes("伝聞")));
  assert.ok(bad.some((p) => p.includes("長谷寺")), "地名を落としたら当たる");
  const used = mechanicalProblems(`${prefix}は鎌倉駅を出て長谷寺まで歩いて、帰りは江ノ電って言ってたよ！`, input, prefix, ["言ってた"]);
  assert.ok(used.some((p) => p.includes("使用済み")));
});

test("機械の確かめ：リンク先と質問", () => {
  const link = one("これ気になってた！", { links: [{ title: "『ほしぞら水族館』リニューアル", host: "news.example.jp" }] });
  const prefix = "今日の午後、テストさん";
  assert.ok(mechanicalProblems(`${prefix}が気になってたものを貼ってたよ！`, link, prefix, []).some((p) => p.includes("リンク先")));
  assert.deepEqual(mechanicalProblems(`${prefix}が『ほしぞら水族館』リニューアルのお知らせを貼ってたよ！`, link, prefix, []), []);
  const ask = one("冬休みのおすすめある？金沢に行くよ");
  assert.ok(mechanicalProblems(`${prefix}は冬休みに金沢に行くって言ってたよ！`, ask, prefix, []).some((p) => p.includes("質問")));
});

test("重い話は具体を書かない", () => {
  const heavy = one("腰の痛みがもう3週間治らない。整形外科で注射してきた", {}, true);
  const prefix = "今日の午後、テストさん";
  assert.deepEqual(mechanicalProblems(`${prefix}、しんどいことがあったみたい。`, heavy, prefix, []), []);
  const specific = mechanicalProblems(`${prefix}は3週間も整形外科に通ってるみたい。`, heavy, prefix, []);
  assert.ok(specific.some((p) => p.includes("数字")));
  assert.ok(specific.some((p) => p.includes("整形外科")));
  assert.ok(mechanicalProblems(`${prefix}、しんどいことがあったみたい！`, heavy, prefix, []).some((p) => p.includes("！")));
});

test("根拠は文字と数字だけで照合する（絵文字・記号の違いでは落とさない）", () => {
  const source = "今日は冬至なのでかぼちゃ（南瓜）🎃食べました";
  assert.deepEqual(missingEvidence([{ claim: "かぼちゃ", evidence: "かぼちゃ(南瓜)食べました" }], source), []);
  assert.deepEqual(missingEvidence([{ claim: "うどん", evidence: "うどんを食べた" }], source), ["うどん"]);
  assert.deepEqual(missingEvidence([{ claim: "x", evidence: "" }], source), ["x"]);
});

type Call = { system: string; user: string };
function fakeChat(answers: (call: Call) => unknown) {
  const calls: Call[] = [];
  const chat = async (messages: { role: string; content: string }[], options: { temperature?: number; maxTokens: number }) => {
    assert.ok(options.temperature !== undefined && options.temperature > 0, "temperature を必ず送る");
    assert.ok(options.maxTokens > 0);
    const call = { system: messages[0].content, user: messages.at(-1)!.content };
    calls.push(call);
    return JSON.stringify(answers(call));
  };
  return { chat, calls };
}

test("短い投稿はモデルを呼ばずに引用し、使っていない言い方を選ぶ", async () => {
  const { chat, calls } = fakeChat(() => assert.fail("呼ばない"));
  const summary = await summarizeDigestItem(one("今日の課題おわり"), { now: NOW, avoid: ["言ってた"], chat });
  assert.deepEqual(summary, { body: "が「今日の課題おわり」ってつぶやいてたよ！", ending: "つぶやいてた", mode: "quote" });
  assert.equal(calls.length, 0);
});

test("生成は機械の確かめと根拠の照合を通ったものだけを使い、通らなければ1回だけ書き直す", async () => {
  const input = one("今日は鎌倉駅から歩いて鶴岡八幡宮まで行ってきた。小町通りのソフトクリームがおいしかった");
  const prefix = "今日の午後、テストさん";
  let drafts = 0;
  const { chat, calls } = fakeChat((call) => {
    if (call.system.includes("固有名詞（作品名")) return { names: ["鎌倉駅", "鶴岡八幡宮", "小町通り", "でっちあげ"] };
    if (call.system.includes("確かめます")) return { claims: [{ claim: "鶴岡八幡宮", evidence: "鶴岡八幡宮まで行ってきた" }], ok: true, problem: "" };
    drafts += 1;
    return {
      sentence:
        drafts === 1
          ? `${prefix}は疲れたから鎌倉駅で休んだって言ってたよ！`
          : `${prefix}は鎌倉駅から歩いて鶴岡八幡宮まで行って、小町通りのソフトクリームがおいしかったって言ってたよ！`,
    };
  });
  const summary = await summarizeDigestItem(input, { now: NOW, avoid: [], chat });
  assert.equal(summary?.mode, "generated");
  assert.equal(summary?.ending, "言ってた");
  assert.ok(summary?.body.startsWith("は鎌倉駅から"));
  assert.equal(drafts, 2);
  const second = calls.filter((call) => call.system.includes("伝聞で1文"))[1];
  assert.match(second.system, /書き直し[\s\S]*前の案「[^」]*疲れたから/);
  // 投稿に無い固有名詞はモデルに渡さない。ユーザーの投稿はいちばん後ろ。
  assert.doesNotMatch(second.system, /でっちあげ/);
  assert.match(second.user, /小町通り/);
});

test("2回とも通らなければ null（今の形に戻す）", async () => {
  const input = one("今日は鎌倉駅から歩いて鶴岡八幡宮まで行ってきた。小町通りのソフトクリームがおいしかった");
  const { chat } = fakeChat((call) => {
    if (call.system.includes("固有名詞（作品名")) return { names: [] };
    if (call.system.includes("確かめます")) return { claims: [{ claim: "江ノ島", evidence: "江ノ島に行った" }], ok: true, problem: "" };
    return { sentence: "今日の午後、テストさんは鎌倉駅から鶴岡八幡宮まで行ったって言ってたよ！" };
  });
  assert.equal(await summarizeDigestItem(input, { now: NOW, avoid: [], chat }), null);
});

test("重い話は固有名詞を抜き出さず、照合もせず、具体の無い文だけを使う", async () => {
  const input = one("腰の痛みがもう3週間治らない。整形外科で注射してきた。しんどい", {}, true);
  const { chat, calls } = fakeChat(() => ({ sentence: "今日の午後、テストさん、しんどいことがあったみたい。" }));
  const summary = await summarizeDigestItem(input, { now: NOW, avoid: [], chat });
  assert.deepEqual(summary, { body: "、しんどいことがあったみたい。", ending: "みたい", mode: "generated" });
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /具体（症状・病名/);
});

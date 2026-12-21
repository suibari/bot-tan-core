import assert from "node:assert/strict";
import { test } from "node:test";
import { keigoIn } from "../src/ai/emojiQuote.js";
import {
  explanationProblem,
  originProblem,
  parseEmojiExplanation,
  unsupportedNameProblem,
  writeEmojiExplanation,
  type EmojiOrigin,
} from "../src/ai/explainEmoji.js";

const PHRASE = "全肯定！";
const NO_ORIGIN: EmojiOrigin = {
  hasOrigin: false, summaryJa: "", summaryEn: "", kindJa: "", kindEn: "", works: [], people: [], rejected: [],
};
const ORIGIN: EmojiOrigin = {
  ...NO_ORIGIN,
  hasOrigin: true,
  works: [{ ja: "遊戯王", en: "Yu-Gi-Oh!", evidence: [1] }],
  people: [{ ja: "城之内", en: "Jonouchi", evidence: [1] }],
  evidenceText: "遊戯王 城之内 Yu-Gi-Oh! Jonouchi",
};
const EN = "It comes from Yu-Gi-Oh! and fits the moment when you cheer for everyone around you.";
const JA = "元ネタは『遊戯王』だよ。みんなを応援したいときに使ってね。";

test("『』《》: 言葉・別の書き方・裏の取れた名前は通し、裏の無い題名は落とす", () => {
  const words = [PHRASE, "ぜんこうてい"];
  const origin = (ja: string, memo = ORIGIN, w = words) => originProblem({ ja, en: EN }, memo, w);
  const names = (ja: string) => unsupportedNameProblem({ ja, en: EN }, ORIGIN, ":x:", "", words);
  for (const quoted of ["『全肯定！』", "『全肯定』", "『ぜんこうてい』", "『城之内』", "『Yu-Gi-Oh!』", "《全肯定！》", "《城之内》"]) {
    assert.equal(origin(`${JA}${quoted}だよ。`), undefined, quoted);
    assert.equal(names(`${JA}${quoted}だよ。`), undefined, quoted);
  }
  for (const title of ["鋼の戦記", "遊戯王GX", "全肯定！の冒険", "全", "！"])
    assert.match(origin(`${JA}『${title}』だよ。`) ?? "", /unverified title/, title);
  for (const quoted of ["『鋼の戦記』", "《鋼の戦記》", "《全肯定！の冒険》"])
    assert.match(names(`${JA}${quoted}だよ。`) ?? "", /not in the search results/, quoted);
  // words を渡さない呼び出しは、これまでどおり。
  assert.match(originProblem({ ja: `${JA}『全肯定！』`, en: EN }, ORIGIN) ?? "", /unverified title/);
});

test("書いてはいけない名前は、言葉の引用の中だけ見逃す", () => {
  const origin = { ...NO_ORIGIN, rejected: ["ガンダム"] };
  const check = (ja: string, words = ["俺がガンダムだ"]) => originProblem({ ja, en: EN }, origin, words);
  assert.equal(check("「俺がガンダムだ」と名乗るときに使ってね。"), undefined);
  assert.match(check("「俺がガンダムだ」はガンダムの台詞だよ。") ?? "", /unverified name ガンダム/);
  assert.match(check("「ガンダムだ」と名乗るときに使ってね。") ?? "", /unverified name/);
  // 書いてはいけない名前そのものは、言葉と同じでも引用させない。
  assert.match(check("「ガンダム」と言うときに使ってね。", ["ガンダム"]) ?? "", /unverified name/);
});

test("固有名詞の検証も、言葉の引用は見ず、ほかの引用と地の文は見る", () => {
  const words = ["スターバースト・ストリーム", "God Finger"];
  const check = (text: { ja?: string; en?: string }) => unsupportedNameProblem({ ja: "あ", en: EN, ...text }, ORIGIN, ":x:", "", words);
  assert.equal(check({ ja: "「スターバースト・ストリーム」は必殺技の名前だよ。" }), undefined);
  assert.match(check({ ja: "「ラヴァ・ゴーレム」は必殺技の名前だよ。" }) ?? "", /ラヴァ・ゴーレム/);
  assert.equal(check({ en: 'People shout "God Finger!" when they go all out.' }), undefined);
  assert.match(check({ en: 'People shout "Lava Golem!" when they go all out.' }) ?? "", /Golem/);
  assert.match(check({ en: 'People shout "God Finger!" at Golem fans.' }) ?? "", /Golem/);
});

const keigo = (ja: string, quotable: string[] = []) => explanationProblem({ ja, en: EN }, "long", quotable);

test("敬語: 言葉・裏の取れた名前の引用は見ず、ほかの引用と地の文は見る", () => {
  const thanks = "ありがとうございます";
  for (const [open, close] of ["「」", "『』", "《》", "“”", '""'])
    assert.equal(keigo(`${open}${thanks}！${close}って伝えたいときに使う言葉だよ。`, [thanks]), undefined, open);
  assert.equal(keigo("『推しが武道館いってくれたら死にます』の台詞だよ。", ["推しが武道館いってくれたら死にます"]), undefined);
  // 引用が言葉でも、地の文が敬語なら落とす。
  assert.match(keigo(`「${thanks}」と伝えたいときに使う言葉ですね。`, [thanks]) ?? "", /keigo \(です\)/);
  assert.match(keigo(`「${thanks}」です。お礼を伝えたいときに使ってね。`, [thanks]) ?? "", /keigo/);
  // 言葉ではない引用は、これまでどおり落とす。
  assert.match(keigo("「助けてください」と言いたいときに使う言葉だよ。", [thanks]) ?? "", /keigo/);
  assert.match(keigo(`「本当に${thanks}」と伝えたいときに使ってね。`, [thanks]) ?? "", /keigo/);
});

test("敬語: 後ろに続く形も拾う", () => {
  for (const text of [
    "うれしいですね", "使えますよ", "人気でした。", "便利でしょう。", "便利でしょうね", "知りませんでした", "使ってくださいね", "使って下さい。",
    "使います。", "食べます！", "見ますか？", "出ます」", "使ってますよ〜", "便利ですが、", "便利ですけど", "便利ですから", "便利なんですよね",
    "人気ですので", "便利ですし、", "便利でしたね", "作りました。", "作りましたよ", "作りましょう", "使えません。", "使えませんよ",
    "いらっしゃいませ", "使ってくださいませ", "便利です（笑）", "投げますよ", "人気でしたっけ", "使いますと、",
  ])
    assert.ok(keigoIn(text), text);
});

test("敬語: ふつうの動詞・名詞の一部は当てない", () => {
  for (const text of [
    "用事を済ます。", "友だちを励ますよ", "友だちをはげます。", "友だちをはげましたよ", "目を覚ます。", "目をさますよ", "お茶を冷ます。", "人をだます。", "人を騙すよ",
    "なりすます。", "耳を澄ますよ", "頭を悩ますね", "用事を済ました。", "励ましたよ", "ますます楽しい", "これでますます元気", "いますぐ使ってね", "いましたいこと",
    "みんなですごいねって言う", "みんなですぐ集まる", "みんなでしたいとき", "電話でしたこと", "子どもですら知ってる", "二人ですねてる",
    "寒いのでしょうがない", "いいでしょ！", "マスクだよ", "使ってくださったお礼", "楽しませてくれる", "ですます調", "お願いしますって頼むとき", "ありがとうございますの気持ち",
  ])
    assert.equal(keigoIn(text), undefined, text);
});

test("英文の日本語: 言葉・裏の取れた名前の引用は通し、地の文と裏の無い引用は落とす", () => {
  const quotable = [PHRASE, "遊戯王"];
  // 『』「」は parse で英語の引用符になる。
  const check = (en: string) =>
    explanationProblem(parseEmojiExplanation(JSON.stringify({ ja: JA, en: `${en} ${EN}` }))!, "long", quotable);
  for (const en of [
    'The words "全肯定！" mean "total yes."', "The words 「全肯定！」 cheer you on.", "The words 『遊戯王』 are the title.",
    "The words “全肯定” cheer you on.", "It's '全肯定！' in Japanese.", "The words 「『全肯定！』」 cheer you on.",
  ])
    assert.equal(check(en), undefined, en);
  for (const [en, left] of [
    ["The word 全肯定 cheers you on.", "全肯定"],
    ['The words "全肯定！" are すごい for everyone.', "すごい"],
    ['The words "鋼の戦記" are a title.', "鋼の戦記"],
    ['The words "全肯定！の冒険" are a title.', "全肯定"],
    ['Between "one" 全肯定 "two" words.', "全肯定"],
  ])
    assert.equal(check(en), `en is not English: Japanese text "${left}"`, en);
  // 引用してよい言葉を渡さなければ、これまでどおり。
  assert.match(explanationProblem({ ja: JA, en: `The words "全肯定！" cheer. ${EN}` }) ?? "", /en is not English/);
});

test("書く段は、言葉と別の書き方を検証へ渡す（言葉を引いた解説を1回で通す）", async (t) => {
  process.env.OLLAMA_BASE_URL = "http://ollama.invalid";
  process.env.OLLAMA_MODEL = "test-model";
  const replies = [
    {
      ja: "『ありがとうございます！』とお礼を伝える言葉だよ。「有難うございます」と書くこともあるんだ。助けてもらったときに使ってね。",
      en: 'The words "ありがとうございます！" are a warm way to say thanks. Use it when a friend helps you out with something big.',
    },
    {
      ja_origin: "『ありがとうございます！』は、お礼の言葉だよ。",
      ja_detail: "「有難うございます」とも書くんだ。",
      ja_usage: "助けてもらったときに使ってね。",
      en_origin: 'The words "ありがとうございます！" are a warm way to say thanks.',
      en_detail: "It carries a lot of gratitude.",
      en_usage: "Use it when a friend helps you out.",
    },
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ message: { content: JSON.stringify(replies.shift()) } })),
  );
  const result = await writeEmojiExplanation({ name: ":arigatou:" }, NO_ORIGIN, {
    phrase: "ありがとうございます", aliases: ["有難うございます"], queries: [], webSearches: 0, evidence: [],
  });
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(result.sources.attempts, 1);
  assert.equal(result.sources.shortAttempts, 1);
});

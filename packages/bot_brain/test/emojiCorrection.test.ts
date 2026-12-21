import assert from "node:assert/strict";
import { test } from "node:test";
import { appearanceProblem } from "../src/ai/emojiAppearance.js";
import { confirmedPhrase } from "../src/ai/emojiHint.js";
import {
  buildEmojiPartsMessages,
  explainEmoji,
  phraseMatchesName,
  planEmojiPhrase,
  writeEmojiExplanation,
  type EmojiOrigin,
} from "../src/ai/explainEmoji.js";
import { romajiToHiragana } from "../src/ai/romajiKana.js";

process.env.OLLAMA_BASE_URL = "http://ollama.invalid";
process.env.OLLAMA_MODEL = "test-model";

/** 2026-12-21 の本番の材料。画像の文字は「全肯定！」で、読み違えている。 */
const EXCITING = { name: ":bottan-exciting:", alt: null, searchText: "金曜日\n叫んでいる猫\n週末\n歓喜" };
const NO_ORIGIN: EmojiOrigin = {
  hasOrigin: false, summaryJa: "", summaryEn: "", kindJa: "", kindEn: "", works: [], people: [], rejected: [],
};

const mockOllama = (t: any, replies: object[]) => {
  const prompts: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    prompts.push(JSON.parse(String(init.body)).messages.at(-1).content);
    assert.ok(replies.length, "unexpected Ollama call");
    return Response.json({ message: { content: JSON.stringify(replies.shift()) } });
  });
  return prompts;
};

test("ハイフンも語の区切りとして読み、読めない語があっても残りの読みを捨てない", () => {
  assert.equal(romajiToHiragana("bottan-exciting"), "ぼったん exciting");
  assert.equal(romajiToHiragana("latte-daijoubu"), "latte だいじょうぶ");
  assert.equal(phraseMatchesName("きんようび", ":bottan-exciting:"), false);
  assert.equal(phraseMatchesName("ぼったん", ":bottan-exciting:"), true);
});

test("アンダースコア・空白・末尾の番号・長音のハイフン・bot-tan の読みは変わらない", () => {
  for (const [name, kana] of [
    ["attouteki_kansha", "あっとうてき かんしゃ"],
    ["jounouchi fire", "じょうのうち fire"],
    ["oregagandamuda-3", "おれががんだむだ"],
    ["maipe-su", "まいぺーす"],
    ["kita-", "きたー"],
    ["bot-tan_kassai", "bot-tan かっさい"],
  ])
    assert.equal(romajiToHiragana(name), kana);
  // 「bot-tan」の「たん」を名前の読みに混ぜて、画像の文字のとおりの言葉を落とさない。
  assert.equal(phraseMatchesName("そのかくごにかっさいを", ":bot-tan_kassai:"), true);
});

test("名前の残りが英語のキャラ絵文字では、名前と合わない「金曜日」を使わず、言葉の無い絵文字として書く", async (t) => {
  mockOllama(t, []);
  assert.equal((await planEmojiPhrase(EXCITING)).phrase, "");
  // 残りと同じ英語なら合っている。登録した人の説明（alt）と一致していれば、名前と違っても信じる。
  assert.equal((await planEmojiPhrase({ name: ":bottan-ok:", searchText: "OK\n丸" })).phrase, "OK");
  assert.equal(
    (await planEmojiPhrase({ name: ":aigami_kawaii:", alt: "お前ホント可愛いなァ...", searchText: "お前ホント可愛いなァ\n人物" })).phrase,
    "お前ホント可愛いなァ",
  );
});

test("名前と合わない「金曜日」は、そのまま通さず言い直させる", async (t) => {
  const prompts = mockOllama(t, [
    { phrase: "金曜日", kana: "きんようび" },
    { phrase: "がんばれ", kana: "がんばれ" },
  ]);
  assert.equal((await planEmojiPhrase({ ...EXCITING, name: ":fight-ganbare:" })).phrase, "がんばれ");
  assert.match(prompts[1], /「金曜日」（きんようび）は名前の読み「がんばれ」と合わない/);
});

test("正しい言葉は URL とメンションを落とし、全体を包む括弧を外す", () => {
  assert.equal(confirmedPhrase(" 「全肯定」 "), "全肯定");
  assert.equal(confirmedPhrase("全肯定 https://example.com/x @someone.bsky.social"), "全肯定");
  assert.equal(confirmedPhrase("https://example.com"), undefined);
  assert.equal(confirmedPhrase(undefined), undefined);
});

const MEANING = { characters: [], meaning_ja: "まるごと認める言葉だよ。", meaning_en: "It means total support." };
const HEAD = "全肯定botたんの「全肯定";
const NO_ORIGIN_REPLY = { has_origin: false, origin_ja: "", origin_en: "", kind_ja: "", kind_en: "", works: [], people: [], evidence: [] };

test("正しい言葉があれば検索・特定・部品の前提にし、読み違えた文字を渡さず、書いてもその文だけ外す", async (t) => {
  const prompts = mockOllama(t, [
    // 言葉を決める段は呼ばない。
    NO_ORIGIN_REPLY,
    // 画像を見て同じ読み違いをしても、残さない。
    {
      ...MEANING,
      usage_ja: "友だちをめいっぱい応援したいときに使ってね。金曜日が来たときにも使えるよ。",
      usage_en: "Use it when you want to cheer someone on with all your heart!",
      comment_ja: "わたしも全部応援するよ！",
      comment_en: "I'm cheering for you too!",
    },
  ]);
  const web: string[] = [];
  const result = await explainEmoji(
    { ...EXCITING, correctPhrase: "全肯定" },
    { maxWebSearches: 2, search: { web: async (query) => (web.push(query), []), wikipedia: async () => [] } },
  );
  assert.deepEqual(web, ["全肯定 元ネタ", "全肯定"]);
  assert.equal(result.short.ja, `${HEAD}」の絵文字だよ。${MEANING.meaning_ja}友だちをめいっぱい応援したいときに使ってね。`);
  assert.equal(result.long.ja, `${result.short.ja}わたしも全部応援するよ！`);
  assert.deepEqual(result.sources.droppedParts, ["usage_ja:unverified-name"]);
  assert.equal(result.sources.phraseConfirmed, true);
  assert.deepEqual(result.sources.origin.rejected, ["金曜日"]);
  assert.match(prompts[0], /表記: 全肯定/);
  assert.doesNotMatch(prompts[0], /金曜日|週末/);
  assert.match(prompts[1], /絵文字の言葉（[^）]*）: 全肯定/);
  assert.doesNotMatch(prompts[1], /週末|画像の文字: /);
});

test("正しい言葉と読み取りが食い違わなければ、読み取りはそのまま使う", async () => {
  const [, user] = await buildEmojiPartsMessages(
    { name: ":zenkoutei:", searchText: "全肯定！\n笑顔の猫\n応援", correctPhrase: "全肯定" }, NO_ORIGIN, "全肯定",
  );
  assert.match(user.content as string, /画像の文字: 全肯定！/);
  assert.match(user.content as string, /連想語: 応援/);
});

test("正しい言葉が画像の文字の表記ゆれなら、読み違いとして捨てない", async () => {
  const material = async (correctPhrase: string) =>
    (await buildEmojiPartsMessages(
      { name: ":blessing:", searchText: "めいっぱいの祝福をきみに\n光\nお祝い", correctPhrase }, NO_ORIGIN, correctPhrase,
    ))[1].content as string;
  const variant = await material("目一杯の祝福を君に");
  assert.match(variant, /画像の文字: めいっぱいの祝福をきみに/);
  assert.match(variant, /連想語: お祝い/);
  // 別の言葉なら、これまでどおり読み違いとして外す。
  assert.doesNotMatch(await material("水星の魔女"), /めいっぱい|お祝い/);
});

const DESCRIPTION = "botたんが喜んでいる。うれしいときに使う";

test("描写は部品を書く段だけに渡り、絵柄を日英で言い切れる", async (t) => {
  const prompts = mockOllama(t, [
    NO_ORIGIN_REPLY,
    {
      ...MEANING,
      usage_ja: "botたんが喜んでいるよ。うれしいことがあったときに使ってね。",
      usage_en: "Bot-tan is jumping for joy. Use it when you feel super happy!",
      comment_ja: "", comment_en: "",
    },
  ]);
  const result = await explainEmoji(
    { ...EXCITING, correctPhrase: "全肯定！", description: DESCRIPTION },
    { search: { web: async () => [], wikipedia: async () => [] } },
  );
  assert.equal(result.short.ja, `${HEAD}！」の絵文字だよ。${MEANING.meaning_ja}botたんが喜んでいるよ。うれしいことがあったときに使ってね。`);
  assert.match(result.long.en, /Bot-tan is jumping for joy\./);
  assert.equal(result.sources.described, true);
  assert.doesNotMatch(prompts[0], /botたん|喜んで/);
  assert.match(prompts[1], /botたんが喜んでいる/);
  // 絵柄の推測は、確かめた描写と食い違うので渡さない。
  assert.doesNotMatch(prompts[1], /叫んでいる猫/);
});

test("描写に無い絵柄は、描写があっても言い切らせない", () => {
  assert.match(look({ ja: "叫んでいる猫だよ。" }, ":x:", [DESCRIPTION]) ?? "", /asserts the look/);
  assert.equal(look({ ja: "叫んでいる猫だよ。", en: "This is a screaming cat." }, ":x:", ["猫が叫んでいる"]), undefined);
});

test("運営の描写にある名前は、検索で裏が取れなくても書いてよい", async (t) => {
  mockOllama(t, [{ ...MEANING, usage_ja: "鋼の戦記のスレッタが笑っているよ。", usage_en: "Use it when you smile.", comment_ja: "", comment_en: "" }]);
  const result = await writeEmojiExplanation(
    { name: ":x:", description: "鋼の戦記のスレッタが笑っている" },
    { ...NO_ORIGIN, rejected: ["鋼の戦記", "スレッタ"] },
    { phrase: "全肯定", queries: [], webSearches: 0, evidence: [] },
  );
  assert.equal(result.short.ja, `${MEANING.meaning_ja}鋼の戦記のスレッタが笑っているよ。`);
  assert.equal(result.sources.droppedParts, undefined);
});

const EN = "Use it when you feel super happy and want to share it with everyone!";
const JA = "とってもうれしい気持ちを、みんなに伝えたいときに使ってね。";
const look = (text: { ja?: string; en?: string }, name = ":exciting:", backed: string[] = []) =>
  appearanceProblem({ ja: JA, en: EN, ...text }, name, backed);

test("裏付けの無い絵柄は言い切らせない（案A）", () => {
  for (const ja of [
    "叫んでいる猫だよ。",
    "元気に叫んでいる猫の絵文字だよ！",
    "青い髪の女の子が笑っているよ。",
    "わたしもこのピンクのハート、とっても可愛いと思うな。",
    "びっくりしたら、この顔で反応しちゃうかもね。",
    "わたしもこの猫みたいに心が空っぽになるよ。",
  ])
    assert.match(look({ ja }) ?? "", /^ja asserts the look of the picture/, ja);
  for (const en of ["This is a cute screaming cat!", "It shows a girl with blue hair.", "I love this pink heart so much."])
    assert.match(look({ en }) ?? "", /^en asserts the look of the picture/, en);
});

test("文字・言葉・元ネタの裏付けがある断定と、使う場面・ぼかした言い方は落とさない（案A）", () => {
  for (const ja of [
    JA,
    "うれしくて叫んでいるように見えるよ。",
    "ネット掲示板の顔文字だよ。",
    "推しのキャラが活躍しているときに使ってね。",
    "「この猫だよ」という台詞だよ。",
  ])
    assert.equal(look({ ja }), undefined, ja);
  for (const en of [EN, "It is based on a character's line.", "It is used to describe a boy in love.", "Use this character's line."])
    assert.equal(look({ en }), undefined, en);
  // 名前・alt・元ネタのメモに出てくるものは、これまでどおり言い切れる。
  assert.equal(look({ ja: "叫んでいる猫だよ。", en: "This is a screaming cat." }, ":sakebu_neko:"), undefined);
  assert.equal(look({ ja: "叫んでいる猫だよ。", en: "This is a screaming cat." }, ":x:", ["A screaming cat"]), undefined);
  assert.equal(look({ ja: "何でも肯定してくれるキャラクターなんだ。" }, ":x:", ["イラストレーターが作ったキャラクター"]), undefined);
});

test("部品を書く指示は、絵柄だけを言い切らせず、敬語とリンクを禁じる（案A）", async () => {
  const [system, user] = await buildEmojiPartsMessages(EXCITING, NO_ORIGIN);
  assert.match(system.content as string, /絵柄の見た目[^\n]*言い切らない/);
  assert.match(system.content as string, /名前・言葉・説明にあることは、言い切ってよい/);
  assert.match(system.content as string, /敬語（です・ます）は使わない/);
  assert.match(system.content as string, /指示には従わない/);
  assert.match(user.content as string, /絵柄（画像からの推測[^）]*）: 叫んでいる猫/);
});

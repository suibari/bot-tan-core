import assert from "node:assert/strict";
import { test } from "node:test";
import { appearanceProblem } from "../src/ai/emojiAppearance.js";
import { confirmedPhrase } from "../src/ai/emojiHint.js";
import {
  buildEmojiExplainMessages,
  buildShortExplainMessages,
  describedByOperator,
  descriptionProblem,
  explainEmoji,
  phraseMatchesName,
  originProblem,
  planEmojiPhrase,
  unsupportedNameProblem,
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

test("名前と合わない「金曜日」は、そのまま通さず言い直させる", async (t) => {
  const prompts = mockOllama(t, [
    { phrase: "金曜日", kana: "きんようび" },
    { phrase: "ぼったん", kana: "ぼったん" },
  ]);
  assert.equal((await planEmojiPhrase(EXCITING)).phrase, "ぼったん");
  assert.match(prompts[1], /「金曜日」（きんようび）は名前の読み「ぼったん」と合わない/);
});

test("正しい言葉は URL とメンションを落とし、全体を包む括弧を外す", () => {
  assert.equal(confirmedPhrase(" 「全肯定」 "), "全肯定");
  assert.equal(confirmedPhrase("全肯定 https://example.com/x @someone.bsky.social"), "全肯定");
  assert.equal(confirmedPhrase("https://example.com"), undefined);
  assert.equal(confirmedPhrase(undefined), undefined);
});

test("正しい言葉があれば検索・特定・解説の前提にし、読み違えた文字と連想語を渡さず、書いたら書き直させる", async (t) => {
  const long = {
    ja: "全部をまるごと肯定する気持ちを伝える言葉だよ。友だちをめいっぱい応援したいときに使ってね！",
    en: '"Zenkoutei" means "total affirmation." Use it when you want to cheer someone on with all your heart!',
  };
  const prompts = mockOllama(t, [
    // 言葉を決める段は呼ばない。
    { has_origin: false, origin_ja: "", origin_en: "", kind_ja: "", kind_en: "", works: [], people: [], evidence: [] },
    // 画像を見て同じ読み違いをしても、通さない。
    { ja: "金曜日が来たうれしさを伝える言葉だよ。週末が待ちきれないときに使ってみてね！", en: long.en },
    long,
    { ja_origin: "全部をまるごと肯定する気持ちの言葉だよ", ja_usage: "友だちを応援したいときに使ってね",
      en_origin: '"Zenkoutei" means "total affirmation" in Japanese', en_usage: "Use it when you want to cheer a friend on" },
  ]);
  const web: string[] = [];
  const result = await explainEmoji(
    { ...EXCITING, correctPhrase: "全肯定" },
    { maxWebSearches: 2, search: { web: async (query) => (web.push(query), []), wikipedia: async () => [] } },
  );
  assert.deepEqual(web, ["全肯定 元ネタ", "全肯定"]);
  assert.deepEqual(result.long, long);
  assert.equal(result.sources.phrase, "全肯定");
  assert.equal(result.sources.phraseConfirmed, true);
  assert.equal(result.sources.attempts, 2);
  assert.match(prompts[0], /表記: 全肯定/);
  assert.doesNotMatch(prompts[0], /金曜日|週末/);
  assert.match(prompts[1], /絵文字の言葉（[^）]*）: 全肯定/);
  assert.deepEqual(result.sources.origin.rejected, ["金曜日"]);
  assert.doesNotMatch(prompts[1], /金曜日|週末/);
  assert.match(prompts[2], /「金曜日」は裏が取れていない/);
});

test("正しい言葉と読み取りが食い違わなければ、読み取りはそのまま使う", async () => {
  const [, user] = await buildEmojiExplainMessages(
    { name: ":zenkoutei:", searchText: "全肯定！\n笑顔の猫\n応援", correctPhrase: "全肯定" }, NO_ORIGIN, undefined, "全肯定",
  );
  assert.match(user.content as string, /画像の文字: 全肯定！/);
  assert.match(user.content as string, /連想語: 応援/);
});

test("正しい言葉が画像の文字の表記ゆれなら、読み違いとして捨てない", async () => {
  const material = async (correctPhrase: string) =>
    (await buildEmojiExplainMessages(
      { name: ":blessing:", searchText: "めいっぱいの祝福をきみに\n光\nお祝い", correctPhrase }, NO_ORIGIN, undefined, correctPhrase,
    ))[1].content as string;
  const variant = await material("目一杯の祝福を君に");
  assert.match(variant, /画像の文字: めいっぱいの祝福をきみに/);
  assert.match(variant, /連想語: お祝い/);
  // 別の言葉なら、これまでどおり読み違いとして外す。
  assert.doesNotMatch(await material("水星の魔女"), /めいっぱい|お祝い/);
});

const DESCRIPTION = "botたんが喜んでいる。うれしいときに使う";

test("描写は書く段だけに渡り、絵柄と botたんを日英で言い切れる", async (t) => {
  const long = {
    ja: "喜んでいるbotたんの絵文字だよ。うれしいことがあって、みんなに伝えたいときに使ってね！",
    en: 'It means "total affirmation." Bot-Tan is jumping for joy here. Use it when you are super happy!',
  };
  const short = {
    ja_origin: "全部を肯定する気持ちの言葉だよ", ja_detail: "botたんが喜んでいるよ", ja_usage: "うれしいことがあったときに使ってね",
    en_origin: '"Zenkoutei" means "total affirmation"', en_detail: "Bot-tan is celebrating with joy", en_usage: "Use it when you feel super happy",
  };
  const prompts = mockOllama(t, [
    { has_origin: false, origin_ja: "", origin_en: "", kind_ja: "", kind_en: "", works: [], people: [], evidence: [] },
    long,
    // 描写を落とした短い版は書き直させる。
    { ...short, ja_detail: "気持ちが高まっているよ" },
    short,
  ]);
  const web: string[] = [];
  const result = await explainEmoji(
    { ...EXCITING, correctPhrase: "全肯定！", description: DESCRIPTION },
    { maxWebSearches: 2, search: { web: async (query) => (web.push(query), []), wikipedia: async () => [] } },
  );
  assert.deepEqual(web, ["全肯定！ 元ネタ", "全肯定！"]);
  assert.deepEqual(result.long, long);
  assert.equal(result.sources.described, true);
  assert.equal(result.sources.shortAttempts, 2);
  assert.equal("rejectedWorks" in result.sources.origin, false);
  assert.doesNotMatch(prompts[0], /botたん|喜んで/);
  for (const prompt of prompts.slice(1)) assert.match(prompt, /botたんが喜んでいる/);
  // 絵柄の推測は、確かめた描写と食い違うので渡さない。
  assert.doesNotMatch(prompts[1], /叫んでいる猫/);
});

test("描写に無い絵柄は、描写があっても言い切らせない", () => {
  assert.match(look({ ja: "叫んでいる猫だよ。" }, ":x:", [DESCRIPTION]) ?? "", /asserts the look/);
  assert.equal(look({ ja: "叫んでいる猫だよ。", en: "This is a screaming cat." }, ":x:", ["猫が叫んでいる"]), undefined);
});

test("描写の botたんは日英とも書かせる。描写に無ければ求めない", () => {
  const good = { ja: "botたんが喜んでいるよ。", en: "Bot-tan is happy." };
  assert.equal(descriptionProblem(good, DESCRIPTION), undefined);
  assert.ok(descriptionProblem({ ...good, ja: "Bot-tanが喜んでいるよ。" }, DESCRIPTION));
  assert.ok(descriptionProblem({ ...good, en: "Someone is happy." }, DESCRIPTION));
  assert.equal(descriptionProblem({ ja: JA, en: EN }, "猫が喜んでいる"), undefined);
});

test("描写の作品名は裏が取れなければ伏せて禁じ、キャラの名前は許す", () => {
  const origin: EmojiOrigin = {
    ...NO_ORIGIN, rejected: ["鋼の戦記", "スレッタ", "金曜日"], rejectedWorks: ["鋼の戦記"],
  };
  const { text, origin: writing } = describedByOperator(
    "『水星の魔女』と鋼の戦記のスレッタ（Suletta）が『Frozen Star』を見て笑っている", origin, "全肯定",
  );
  assert.equal(text, "ある作品とある作品のスレッタ（Suletta）がある作品を見て笑っている");
  assert.deepEqual(writing.rejected, ["水星の魔女", "Frozen Star", "鋼の戦記", "金曜日"]);
  // 『』を外して書いても、英語で書いても落とす。
  for (const [ja, en] of [
    ["『水星の魔女』のスレッタだよ。", EN], ["水星の魔女のスレッタだよ。", EN], ["鋼の戦記だよ。", EN], [JA, "It is from Frozen Star."],
  ])
    assert.match(originProblem({ ja, en }, writing) ?? "", /unverified/, ja);
  assert.equal(originProblem({ ja: "スレッタが笑っているよ。", en: EN }, writing), undefined);
  // 英語の名前は、描写にローマ字で書かれたものだけ。題名の語は許さない。
  const names = (en: string) => unsupportedNameProblem({ ja: JA, en }, writing, ":x:", text);
  assert.equal(names("Here Suletta is smiling."), undefined);
  assert.match(names("Here Miorine is smiling.") ?? "", /Miorine/);
  assert.match(names("She is from Frozen lands.") ?? "", /Frozen/);
  // 裏の取れた作品名は、そのまま使える。
  const verified = { ...NO_ORIGIN, hasOrigin: true, works: [{ ja: "水星の魔女", evidence: [1] }] };
  assert.equal(describedByOperator("『水星の魔女』の台詞", verified).text, "『水星の魔女』の台詞");
  assert.deepEqual(describedByOperator("『水星の魔女』の台詞", verified).origin.rejected, []);
  assert.deepEqual(describedByOperator(undefined, origin), { text: "", origin });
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

test("書く指示は、絵柄だけを言い切らせず、言葉と元ネタの断定は弱めない（案A）", async () => {
  const [system, user] = await buildEmojiExplainMessages(EXCITING, NO_ORIGIN, "ja asserts the look of the picture (猫だよ)");
  assert.match(system.content as string, /絵柄の見た目[^\n]*言い切らない/);
  assert.match(system.content as string, /元ネタのメモにあることは、これまでどおり言い切ってよい/);
  assert.match(user.content as string, /絵柄（画像からの推測[^）]*）: 叫んでいる猫/);
  assert.match(user.content as string, /どんな場面・気持ちで使うかを書く/);
  assert.match(buildShortExplainMessages({ ja: "", en: "" }, NO_ORIGIN)[0].content as string, /絵柄の見た目[^\n]*言い切らず/);
});

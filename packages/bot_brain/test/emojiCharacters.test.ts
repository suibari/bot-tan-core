import assert from "node:assert/strict";
import { test } from "node:test";
import { EMOJI_CHARACTERS } from "@bsky-affirmative-bot/shared-configs";
import { charactersInName, identifyCharacters, isCharacterName, mentionsSecret, withoutCharacterNames } from "../src/ai/emojiCharacters.js";
import { contextLines, EMOJI_CONTEXT_LIMITS, usageLevel, type EmojiContext } from "../src/ai/emojiContext.js";
import { explainEmoji, settleCharacterReading } from "../src/ai/explainEmoji.js";

process.env.OLLAMA_BASE_URL = "http://ollama.invalid";
process.env.OLLAMA_MODEL = "test-model";

const ids = (name: string) => charactersInName(name).map(({ id }) => id);

test("名前に latte / bottan / kotomi があれば、そのキャラとみなす", () => {
  assert.deepEqual(ids(":latte-daijoubu:"), ["latte"]);
  // 飲み物との切り分け条件は付けない（2026-12-22 オーナー決定）。
  assert.deepEqual(ids(":cafe_latte:"), ["latte"]);
  for (const name of [":bottan-igyo:", ":bot-tan_kassai:", ":BotTan:", ":zenkoutei_bot_tan:"]) assert.deepEqual(ids(name), ["bottan"], name);
  for (const name of [":kotomi_ganbare:", ":watakotomi:", ":kotomitan:"]) assert.deepEqual(ids(name), ["kotomi"], name);
  assert.deepEqual(ids(":bottan_latte:"), ["bottan", "latte"]);
  // ローマ字の一部に偶然出ただけのもの。
  for (const name of [":sabottanda:", ":konokotomite:", ":kizuna_power:"]) assert.deepEqual(ids(name), [], name);
  assert.equal(withoutCharacterNames(":bottan-igyo:"), "igyo");
  for (const phrase of ["ぼったん", "botたん", "ラテちゃん", "ことみ"]) assert.equal(isCharacterName(phrase), true, phrase);
  assert.equal(isCharacterName("ラテアート"), false);
});

const identify = (over: Partial<Parameters<typeof identifyCharacters>[0]>) =>
  identifyCharacters({ name: ":kizuna_power:", told: [], look: "", ...over }).map(({ id }) => id);

test("名前にパターンの無い絵文字は、確かな手がかりが揃ったときだけキャラと認める", () => {
  const context: EmojiContext = { neighbors: [{ name: ":bottan-iine:" }], series: [":latte_ok:"] };
  const look = "水色の髪の女の子とピンクの髪の女の子";
  // alt や運営の描写に名前があれば、それで決まる。
  assert.deepEqual(identify({ told: ["botたんとラテちゃんの絆"] }), ["bottan", "latte"]);
  // モデルの答えは、絵柄の特徴と近い絵文字の両方が合うときだけ信じる。
  assert.deepEqual(identify({ claimed: ["bottan", "latte"], look, context }), ["bottan", "latte"]);
  assert.deepEqual(identify({ claimed: ["bottan"], look }), []);
  assert.deepEqual(identify({ claimed: ["bottan"], look: "女の子", context }), []);
  assert.deepEqual(identify({ look, context }), []);
});

test("ことみちゃんの秘密の設定は、同定の手がかりにしか使わない", () => {
  const [, , kotomi] = EMOJI_CHARACTERS;
  assert.equal(mentionsSecret("元はめんだこなんだよ。", [kotomi], []), true);
  assert.equal(mentionsSecret("She used to be an octopus.", [kotomi], []), true);
  // めんだこ自身の絵文字は、そのまま説明できる。
  assert.equal(mentionsSecret("めんだこの絵文字だよ。", [], [":mendako:"]), false);
  assert.equal(mentionsSecret("An octopus.", [], []), false);
});

test("キャラの絵文字では、名前と合わない画像の文字と連想語を弱める", () => {
  const exciting = { name: ":bottan-exciting:", searchText: "金曜日\n笑顔\n週末\n歓喜" };
  assert.deepEqual(settleCharacterReading(exciting, ""), { input: { ...exciting, searchText: "\n笑顔" }, misread: "金曜日" });
  const daijoubu = { name: ":latte-daijoubu:", searchText: "大丈夫？\n笑顔\n週末" };
  assert.deepEqual(settleCharacterReading(daijoubu, "大丈夫"), { input: { ...daijoubu, searchText: "大丈夫？\n笑顔" } });
  const other = { name: ":exciting:", searchText: "金曜日\n笑顔\n週末" };
  assert.deepEqual(settleCharacterReading(other, ""), { input: other });
});

test("材料は件数と長さに上限があり、使われ方は数字ではなく段階で渡す", () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ name: `:n${i}:`, note: "あ".repeat(500) }));
  const lines = contextLines({ neighbors: many, series: many.map(({ name }) => name), usage: { uses: 12345, users: 678 } });
  assert.equal(lines.length, 3);
  assert.equal(lines[0].match(/n\d+（/g)?.length, EMOJI_CONTEXT_LIMITS.neighbors);
  assert.equal(EMOJI_CONTEXT_LIMITS.neighbors, 8);
  assert.doesNotMatch(lines[0], new RegExp(`あ{${EMOJI_CONTEXT_LIMITS.note + 1}}`));
  assert.equal(lines[1].match(/n\d+/g)?.length, EMOJI_CONTEXT_LIMITS.series);
  assert.doesNotMatch(lines[2], /\d/);
  assert.match(lines[2], /とてもよく使われている/);
  assert.equal(usageLevel({ uses: 500, users: 1 }), "ときどき使われている");
  assert.deepEqual(contextLines(undefined), []);
  assert.deepEqual(contextLines({}), []);
});

const PARTS = {
  characters: ["kotomi"],
  meaning_ja: "うれしい気持ちだよ。元はめんだこなんだよ。", meaning_en: "It shows joy.",
  usage_ja: "ぼっちちゃんみたいに驚いたときに使ってね。", usage_en: "Use it when you are happy.",
  comment_ja: "わたしもうれしい！", comment_en: "I'm happy too!",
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
const noSearch = {
  web: async () => assert.fail("検索しない"),
  wikipedia: async () => assert.fail("検索しない"),
};

test("言葉の無いキャラの絵文字は、検索せずに、名前・意味・使う場面だけで公開する", async (t) => {
  const prompts = mockOllama(t, [{ ...PARTS, usage_ja: "いいことがあったときに使ってね。" }]);
  const result = await explainEmoji(
    { name: ":kotomi_happy:", searchText: "金曜日\n笑顔\n週末", context: { neighbors: [{ name: ":yatta:", note: "やった" }], series: [":kotomi_ok:"], usage: { uses: 4321, users: 50 } } },
    { search: noSearch },
  );
  assert.equal(result.short.ja, "ことみちゃんの絵文字だよ。うれしい気持ちだよ。いいことがあったときに使ってね。");
  assert.match(result.short.en, /^It's an emoji of Kotomi-chan, an idol and Bot-tan's best friend\. /);
  assert.deepEqual(result.sources.characters, ["kotomi"]);
  assert.deepEqual(result.sources.droppedParts, ["meaning_ja:secret"]);
  // 材料は書く段に渡る。読み違えた文字・連想語・使われた回数は渡らない。
  assert.match(prompts[0], /意味の近い絵文字[^\n]*yatta（やった）/);
  assert.match(prompts[0], /同じシリーズの絵文字: kotomi_ok/);
  assert.match(prompts[0], /綿多ことみ/);
  assert.doesNotMatch(prompts[0], /画像の文字|週末|4321/);
  assert.match(prompts[0], /書いてはいけない名前[^\n]*金曜日/);
});

test(":bottan-igyo: 型：根拠に無い作品名は外し、botたんの絵文字として公開する", async (t) => {
  mockOllama(t, [
    { phrase: "ぼったんいぎょ", kana: "ぼったんいぎょ" },
    { has_origin: true, origin_ja: "『ぼっち・ざ・ろっく！』のセリフ", origin_en: "", kind_ja: "アニメのセリフ", kind_en: "", works: [{ ja: "ぼっち・ざ・ろっく！" }], people: [{ ja: "ぼっちちゃん" }], evidence: [1] },
    { ...PARTS, characters: ["bottan"], meaning_ja: "驚いた声だよ。" },
  ]);
  const hits = [{ title: "ぼっち・ざ・ろっく！ ぼっちちゃんの奇行まとめ", url: "https://dic.pixiv.net/a/b", snippet: "後藤ひとりの名言。" }];
  const result = await explainEmoji({ name: ":bottan-igyo:" }, { search: { web: async () => hits, wikipedia: async () => [] } });
  assert.equal(result.short.ja, "全肯定botたんの絵文字だよ。驚いた声だよ。");
  assert.doesNotMatch(JSON.stringify([result.short, result.long]), /ぼっち/);
});

test("作品名に混ざったサイト名や種類の語を落とす", async (t) => {
  const run = async (work: string, title: string) => {
    mockOllama(t, [
      { phrase: "城之内ファイヤー", kana: "じょうのうちふぁいやー" },
      { has_origin: true, origin_ja: "", origin_en: "", kind_ja: "", kind_en: "", works: [{ ja: work }], people: [], evidence: [1] },
      { ...PARTS, characters: [], meaning_ja: "熱い言葉だよ。", usage_ja: "燃えるときに使ってね。" },
    ]);
    const hits = [{ title, url: "https://example.com/1", snippet: "" }];
    const result = await explainEmoji({ name: ":jounouchi_fire:" }, { search: { web: async () => hits, wikipedia: async () => [] } });
    t.mock.restoreAll();
    return result.sources.origin.works.map(({ ja }) => ja);
  };
  assert.deepEqual(await run("遊戯王2ch辞典", "城之内ファイヤー - 遊戯王2ch辞典"), ["遊戯王"]);
  assert.deepEqual(await run("遊戯王映画", "遊戯王映画「城之内ファイヤー」"), ["遊戯王"]);
  assert.deepEqual(await run("魔法辞典", "『魔法辞典』の「城之内ファイヤー」"), ["魔法辞典"]);
});

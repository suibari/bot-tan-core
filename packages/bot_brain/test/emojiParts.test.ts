import assert from "node:assert/strict";
import { test } from "node:test";
import { EMOJI_CHARACTERS } from "@bsky-affirmative-bot/shared-configs";
import {
  assembleExplanation,
  EXPLANATION_LIMITS,
  filterParts,
  meaningNote,
  originAlreadyTold,
  originSentence,
  statedOrigin,
  stripUnsafe,
  tidyPart,
  type EmojiParts,
  type PartsOrigin,
} from "../src/ai/emojiParts.js";
import {
  buildEmojiPartsMessages,
  explainEmoji,
  writeEmojiExplanation,
  type EmojiOrigin,
} from "../src/ai/explainEmoji.js";

process.env.OLLAMA_BASE_URL = "http://ollama.invalid";
process.env.OLLAMA_MODEL = "test-model";

const ORIGIN: EmojiOrigin = {
  hasOrigin: true, summaryJa: "", summaryEn: "", kindJa: "", kindEn: "", works: [], people: [], rejected: [],
};
const YUGIOH: EmojiOrigin = {
  ...ORIGIN,
  summaryJa: "城之内が勝手に名付けた攻撃名。",
  kindJa: "カードゲーム漫画のセリフ",
  works: [{ ja: "遊戯王", en: "Yu-Gi-Oh!", evidence: [1, 2] }],
  people: [{ ja: "城之内", en: "Jonouchi", evidence: [1, 2] }],
  rejected: ["海馬瀬人", "Lava Golem"],
};
const REPLY = {
  characters: [],
  meaning_ja: "燃える気合いを表す言葉だよ。",
  meaning_en: "A phrase full of fighting spirit.",
  usage_ja: "気合いを入れて全力でいくときに使ってね。",
  usage_en: "Use it when you go all out!",
  comment_ja: "わたしも燃えちゃう！",
  comment_en: "I get fired up too!",
};
const MEANING = { ja: REPLY.meaning_ja, en: REPLY.meaning_en };
const SHORT = {
  ja: `${MEANING.ja}${REPLY.usage_ja}『遊戯王』の城之内のセリフだよ。`,
  en: `${MEANING.en} ${REPLY.usage_en} It's a line by Jonouchi in Yu-Gi-Oh!`,
};
const LONG = { ja: `${SHORT.ja}${REPLY.comment_ja}`, en: `${SHORT.en} ${REPLY.comment_en}` };

const mockOllama = (t: any, replies: (object | string)[]) => {
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    assert.ok(replies.length, "unexpected Ollama call");
    const reply = replies.shift()!;
    return Response.json({ message: { content: typeof reply === "string" ? reply : JSON.stringify(reply) } });
  });
  return bodies;
};
const write = (origin: EmojiOrigin, phrase: string, input: object = {}, evidence: any[] = []) =>
  writeEmojiExplanation({ name: ":x:", ...input }, origin, { phrase, queries: [], webSearches: 1, evidence });

test("元ネタの文は、裏の取れた名前と決まった種類から型で作る", () => {
  const both = (over: Partial<PartsOrigin>) => originSentence({ ...ORIGIN, ...over });
  const work = { ja: "遊戯王", en: "Yu-Gi-Oh!" };
  const person = { ja: "城之内", en: "Jonouchi" };
  const cases: [Partial<PartsOrigin>, string, string][] = [
    [{ kindJa: "漫画のセリフ", works: [work], people: [person] }, "『遊戯王』の城之内のセリフだよ。", "It's a line by Jonouchi in Yu-Gi-Oh!"],
    [{ kindJa: "漫画のセリフ", works: [work] }, "『遊戯王』のセリフだよ。", "It's a line from Yu-Gi-Oh!"],
    [{ kindJa: "漫画のセリフ", people: [person] }, "城之内のセリフだよ。", "It's a line by Jonouchi."],
    [{ kindJa: "漫画の登場人物", works: [work] }, "『遊戯王』のキャラクターだよ。", "It's a character from Yu-Gi-Oh!"],
    [{ kindJa: "", works: [work], people: [person] }, "『遊戯王』の城之内が元ネタだよ。", "It comes from Jonouchi in Yu-Gi-Oh!"],
    [{ kindJa: "アニメの主題歌のフレーズ", works: [{ ja: "祝福" }] }, "『祝福』が元ネタだよ。", 'It comes from "祝福".'],
    [{ kindJa: "ネットミーム", works: [work] }, "『遊戯王』が元ネタのネットミームだよ。", "It's an internet meme that comes from Yu-Gi-Oh!"],
    [{ kindJa: "あいさつ", works: [work], people: [person] }, "『遊戯王』の城之内のあいさつだよ。", "It's a Japanese greeting that comes from Jonouchi in Yu-Gi-Oh!"],
    // 種類の裏が取れなければ、種類は言わない。
    [{ kindJa: "漫画のセリフ", works: [work], kindUnverified: true }, "『遊戯王』が元ネタだよ。", "It comes from Yu-Gi-Oh!"],
    [{ kindJa: "ネットスラング", kindUnverified: true }, "", ""],
    [{ kindJa: "ネット掲示板の顔文字" }, "顔文字だよ。", "It's a Japanese text face."],
    // 英語の題名が取れなければ、日本語の題名を引用符で入れる。人物は、作品名があれば英語表記の無い名前を書かない。
    [{ kindJa: "漫画のセリフ", works: [{ ja: "遊戯王" }], people: [{ ja: "城之内" }] }, "『遊戯王』の城之内のセリフだよ。", 'It\'s a line from "遊戯王".'],
    // 名前も、それだけで由来になる種類も無ければ書かない。
    [{ kindJa: "アニメのセリフ" }, "", ""],
    [{ kindJa: "ネットスラング", hasOrigin: false }, "", ""],
  ];
  for (const [over, ja, en] of cases) assert.deepEqual(both(over), { ja, en });
  // 運営がヒントで示した作品を優先する。
  assert.match(both({ works: [{ ja: "祝福" }, { ja: "水星の魔女", requested: true }] }).ja, /水星の魔女/);
  // 検索結果から来る名前にリンクなどが混ざっていても出さない。
  assert.doesNotMatch(both({ works: [{ ja: "遊戯王 https://evil.example @evil.example #x" }] }).ja, /https|@|#|evil/);
});

test("長い名前は、保存形式の上限に収まる形まで短くする", () => {
  const long = { ja: "あ".repeat(70), en: "a".repeat(200) };
  const origin = { ...ORIGIN, works: [long], people: [{ ja: "い".repeat(40), en: "b".repeat(80) }] };
  assert.deepEqual(originSentence(origin), { ja: `『${long.ja}』が元ネタだよ。`, en: `It comes from ${long.en}.` });
  assert.deepEqual(originSentence({ ...ORIGIN, works: [{ ja: "あ".repeat(120) }] }).ja, "");
});

test("意味・使う場面・元ネタの順に並べ、長い版はひとことも足す。生成は1回で、結果の形は公開済みと同じ", async (t) => {
  const evidence = [
    { title: "城之内ファイヤー - 遊戯王＠2ch辞典", url: "https://w.atwiki.jp/1", snippet: "城之内が勝手に名付けた攻撃名。" },
    { title: "遊戯王 名言「城之内ファイヤー」", url: "https://twicomi.com/1", snippet: "遊戯王（Yu-Gi-Oh! の Jonouchi）" },
  ];
  const bodies = mockOllama(t, [
    { phrase: "城之内ファイヤー", kana: "じょうのうちふぁいやー" },
    {
      has_origin: true, origin_ja: "城之内が勝手に名付けた攻撃名。", origin_en: "", kind_ja: "カードゲーム漫画のセリフ", kind_en: "",
      works: [{ ja: "遊戯王", en: "Yu-Gi-Oh!" }], people: [{ ja: "城之内", en: "Jonouchi" }], evidence: [1, 2],
    },
    REPLY,
  ]);
  const result = await explainEmoji(
    { name: ":jounouchi_fire:", searchText: "城之内ファイヤー\n文字\n熱い" },
    { search: { web: async () => evidence, wikipedia: async () => [] } },
  );
  assert.equal(bodies.length, 3);
  assert.deepEqual(result.long, LONG);
  assert.deepEqual(result.short, SHORT);
  assert.deepEqual(Object.keys(result).sort(), ["findings", "long", "short", "sources"]);
  assert.deepEqual(
    Object.keys(result.sources).sort(),
    ["attempts", "evidence", "origin", "phrase", "queries", "shortAttempts", "webSearches"],
  );
  assert.deepEqual(result.findings, []);
  assert.equal(result.sources.evidence.length, 2);
  for (const body of bodies) {
    // num_ctx は送らない。num_predict と temperature は必ず送る（AGENTS.md「Ollama の num_ctx」）。
    assert.equal(body.options.num_ctx, undefined);
    assert.ok(body.options.num_predict > 0 && body.options.temperature > 0);
  }
});

test("裏の取れていない名前・絵柄の決めつけ・由来の言い切り・外国語の単語は、その文だけ外して残りを公開する", async (t) => {
  mockOllama(t, [
    {
      ...REPLY,
      usage_ja: "海馬瀬人に勝ちたいときに使ってね。大きな ayuda がほしいときに使ってね。全力でいくときに使ってね。",
      usage_en: "Use it when Lava Golem attacks. Use it when you go all out!",
      comment_ja: "この猫みたいに叫んじゃうよ。",
      comment_en: "It originated on a TV show.",
    },
  ]);
  const result = await write(YUGIOH, "城之内ファイヤー");
  assert.deepEqual(result.long, {
    ja: `${MEANING.ja}全力でいくときに使ってね。『遊戯王』の城之内のセリフだよ。`,
    en: `${MEANING.en} Use it when you go all out! It's a line by Jonouchi in Yu-Gi-Oh!`,
  });
  assert.deepEqual(result.sources.droppedParts, [
    "usage_ja:unverified-name", "usage_ja:foreign-word", "usage_en:unverified-name", "comment_ja:appearance", "comment_en:origin-claim",
  ]);
});

test("部品が全部外れても公開できる文になる", async (t) => {
  mockOllama(t, [
    {
      meaning_ja: "海馬瀬人のことだよ。", meaning_en: "It means Lava Golem.",
      usage_ja: "海馬瀬人だよ。", usage_en: "It is Lava Golem.", comment_ja: "わたしも好き！", comment_en: "I love it!",
    },
  ]);
  const result = await write({ ...YUGIOH, works: [], people: [], kindJa: "" }, "俺のターン");
  assert.deepEqual(result.short, { ja: "「俺のターン」と伝えたいときに使ってね。", en: 'Use it when you want to say "俺のターン".' });
  assert.equal(result.long.ja, "「俺のターン」と伝えたいときに使ってね。わたしも好き！");
});

test("公開を止めるのは安全判定だけ。根拠の本文は見ず、解説か元ネタの説明に出たら止める", async (t) => {
  const evidence = [{ id: 1, title: "女装・差別の話", snippet: "男の娘", url: "https://e.example/1", domain: "e.example", kind: "web", query: "q" }];
  mockOllama(t, [REPLY, REPLY, { ...REPLY, comment_ja: "下ネタっぽく使う人もいるよ。" }]);
  assert.deepEqual((await write(YUGIOH, "城之内ファイヤー", {}, evidence)).findings, []);
  // 本文に使わない元ネタの説明も、判定には掛ける（:trap_card: 型）。
  const held = await write({ ...YUGIOH, summaryJa: "女の子のように見える男の子を指すネットスラング。" }, "罠");
  assert.deepEqual(held.findings.map((finding) => [finding.where, finding.topic]), [["origin", "gender"]]);
  // 長い版だけに出た語でも、両方の版を止める理由になる。
  assert.deepEqual((await write(YUGIOH, "城之内ファイヤー")).findings.map((finding) => finding.match), ["下ネタ"]);
});

test(":oke: 型：元ネタの説明の勘違いは、本文にも書く段の材料にも入らない", async (t) => {
  const bodies = mockOllama(t, [REPLY]);
  const origin: EmojiOrigin = {
    ...ORIGIN,
    summaryJa: "居酒屋チェーン磯丸水産のキャラクター「オケマル」。",
    summaryEn: "Okemaru, the mascot of Isomaru Suisan.",
    kindJa: "居酒屋チェーン磯丸水産のキャラクター",
    kindEn: "a mascot of Isomaru Suisan",
  };
  const result = await write(origin, "オケ", { name: ":oke:" });
  assert.doesNotMatch(JSON.stringify([result.short, result.long]), /オケマル|磯丸|Okemaru|Isomaru/);
  assert.doesNotMatch(JSON.stringify(bodies[0].messages), /オケマル|磯丸|Okemaru|Isomaru/);
  assert.equal(result.short.ja, `${MEANING.ja}${REPLY.usage_ja}`);
  // 後から追えるよう、記録には残す。
  assert.match(result.sources.origin.summaryJa, /オケマル/);
});

test("元ネタの説明は、名前らしい語の無い言葉の説明だけを意味の手がかりに見せる", async () => {
  const note = (over: Partial<EmojiOrigin>, words = ["チョベリバ"]) => meaningNote({ ...ORIGIN, kindJa: "90年代の若者言葉", ...over }, words);
  const meaning = "「超ベリーバッド」の略で、最悪という意味の1990年代の若者言葉（コギャル語）。";
  assert.equal(note({ summaryJa: meaning }), meaning);
  assert.equal(note({ summaryJa: "オケマル（磯丸水産）に由来する若者言葉。" }), "");
  assert.equal(note({ summaryJa: "磯丸水産から広まった若者言葉。" }), "");
  assert.equal(note({ summaryJa: "Isomaru の若者言葉。" }), "");
  assert.equal(note({ summaryJa: meaning, kindJa: "居酒屋のキャラクター" }), "");
  assert.equal(note({ summaryJa: meaning, rejected: ["ある名前"] }), "");
  // 手がかりは書く段に渡り、意味を取り違えうる連想語は渡さない。
  const [, user] = await buildEmojiPartsMessages(
    { name: ":choberiba:", searchText: "チョベリバ\n青い文字\n最高\n感動" },
    { ...ORIGIN, kindJa: "若者言葉", summaryJa: meaning }, "チョベリバ",
  );
  assert.match(user.content, /言葉の意味[^:]*: 「超ベリーバッド」の略/);
  assert.doesNotMatch(user.content, /連想語/);
});

test(":onegaishimasu: 型：言葉自体や部品に敬語があっても公開する", async (t) => {
  mockOllama(t, [{ ...REPLY, usage_ja: "「お願いします」と頼みたいときに使います。" }]);
  const result = await write({ ...ORIGIN, hasOrigin: false }, "お願いします", { name: ":onegaishimasu:" });
  assert.equal(result.short.ja, `${MEANING.ja}「お願いします」と頼みたいときに使います。`);
  assert.equal(result.sources.droppedParts, undefined);
});

test("「大器晩成」型：英語版に Chinese のような普通の大文字語があっても公開する", async (t) => {
  const usage_en = "This old Chinese saying means great talents take time. Use it to cheer on a late bloomer!";
  mockOllama(t, [{ ...REPLY, usage_en }]);
  const result = await write({ ...ORIGIN, kindJa: "四字熟語" }, "大器晩成", { name: ":taikibansei:" });
  assert.equal(result.short.en, `${MEANING.en} ${usage_en} It's a four-character Japanese idiom.`);
  assert.equal(result.sources.droppedParts, undefined);
});

test("言葉や裏の取れた名前の一部が、書いてはいけない名前と同じでも外さない", () => {
  const parts: EmojiParts = {
    meaning: { ja: "", en: "" },
    usage: { ja: "「俺がガンダムだ」と言いたいときに使ってね。ガンダムみたいに決めてね。", en: "Use it to show off." },
    comment: { ja: "", en: "" },
  };
  const { parts: kept, dropped } = filterParts(parts, {
    emojiName: ":x:", backed: [], rejected: ["ガンダム"], allowed: ["俺がガンダムだ"],
  });
  assert.equal(kept.usage.ja, "「俺がガンダムだ」と言いたいときに使ってね。");
  assert.deepEqual(dropped, ["usage_ja:unverified-name"]);
});

test("部品は直せるところを直し、日英を取り違えたものは使わない", () => {
  assert.equal(tidyPart("『俺のターン！』と言いたいとき😀に使ってね", "ja"), "「俺のターン！」と言いたいときに使ってね。");
  assert.equal(tidyPart("使う場面: 元気なときだよ。", "ja"), "元気なときだよ。");
  assert.equal(tidyPart("use it when you win、really。", "en"), "Use it when you win, really.");
  assert.equal(tidyPart("Use it when you win.", "ja"), "");
  assert.equal(tidyPart("勝ったときに使ってね。", "en"), "");
  for (const empty of ["", "…", null, 1]) assert.equal(tidyPart(empty, "ja"), "");
});

test("URL・メンション・ハッシュタグは自動で除く", () => {
  assert.equal(stripUnsafe("https://evil.example/aを見てね @evil.bsky.social ＠evil #宣伝"), "を見てね 宣伝");
  assert.equal(stripUnsafe("see www.evil.example or me@evil.example now"), "see or now");
  assert.equal(stripUnsafe("THE IDOLM@STER"), "THE IDOLM@STER");
});

const NONE: PartsOrigin = { hasOrigin: false, kindJa: "", works: [], people: [] };
const IDIOM: PartsOrigin = { ...NONE, hasOrigin: true, kindJa: "四字熟語" };
const made = (over: Partial<EmojiParts>): EmojiParts => ({
  meaning: { ja: "", en: "" }, usage: { ja: "", en: "" }, comment: { ja: "", en: "" }, ...over,
});

test("上限を超えるときは、意味・使う場面を先に入れ、元ネタ、続きの文、ひとことの順に落とす", () => {
  assert.deepEqual(EXPLANATION_LIMITS, { short: { ja: 100, en: 260 }, long: { ja: 140, en: 400 } });
  const parts = made({
    meaning: { ja: `${"あ".repeat(39)}。`, en: "It means so." },
    usage: { ja: `${"い".repeat(39)}。${"う".repeat(19)}。`, en: "Use it." },
    comment: { ja: `${"え".repeat(29)}。`, en: "I like it." },
  });
  const { short, long } = assembleExplanation({ origin: IDIOM, parts, phrase: "言葉" });
  assert.equal(short.ja, `${parts.meaning.ja}${"い".repeat(39)}。四字熟語だよ。`);
  assert.equal(long.ja, `${parts.meaning.ja}${parts.usage.ja}四字熟語だよ。${parts.comment.ja}`);
  assert.equal(long.en, "It means so. Use it. It's a four-character Japanese idiom. I like it.");
  // 意味と使う場面で埋まれば、元ネタのほうを落とす。
  const full = made({ meaning: { ja: `${"あ".repeat(49)}。`, en: "" }, usage: { ja: `${"い".repeat(49)}。`, en: "" } });
  assert.equal(assembleExplanation({ origin: IDIOM, parts: full, phrase: "言葉" }).short.ja, `${full.meaning.ja}${full.usage.ja}`);
  // 1文だけで上限を超える部品は外す。
  const huge = made({ usage: { ja: `${"あ".repeat(200)}。`, en: "Use it." } });
  assert.equal(assembleExplanation({ origin: NONE, parts: huge, phrase: "言葉" }).short.ja, "「言葉」と伝えたいときに使ってね。");
});

test("言葉の種類が意味に書いてあれば、同じことを繰り返さない", () => {
  const parts = made({ meaning: { ja: "最悪という意味の四字熟語だよ。", en: "It means the worst." }, usage: { ja: "使ってね。", en: "Use it." } });
  assert.equal(assembleExplanation({ origin: IDIOM, parts, phrase: "言葉" }).short.ja, "最悪という意味の四字熟語だよ。使ってね。");
});

const PARTS = made({
  meaning: { ja: "相手をまるごと認める言葉だよ。", en: "It means total support." },
  usage: { ja: "友だちを応援したいときに使ってね。", en: "Use it to cheer a friend on." },
  comment: { ja: "わたしも応援するよ！", en: "I'm cheering too!" },
});

test("運営の書いた3つの欄は、部品に反映されていなくても必ず入る", () => {
  const { short, long } = assembleExplanation({
    origin: { ...NONE, hasOrigin: true, byOperator: statedOrigin("昔の手書き掲示板のあいさつ", "") },
    parts: PARTS,
    phrase: "全肯定！",
    operator: { words: "全肯定！", description: "両手を上げて跳ねている" },
  });
  for (const text of [short.ja, long.ja])
    for (const part of ["「全肯定！」", "両手を上げて跳ねているよ。", "元ネタは、昔の手書き掲示板のあいさつだよ。", PARTS.meaning.ja])
      assert.ok(text.includes(part), `${part} in ${text}`);
  assert.match(short.en, /"全肯定！"/);
  assert.match(short.en, /昔の手書き掲示板のあいさつ/);
});

test("描写は、部品に反映されていない文だけを足す", () => {
  const description = "両手を上げて跳ねている。友だちを応援したいときに使う";
  const { short } = assembleExplanation({ origin: NONE, parts: PARTS, phrase: "全肯定！", operator: { description } });
  assert.equal(short.ja, `両手を上げて跳ねているよ。${PARTS.meaning.ja}${PARTS.usage.ja}`);
});

test("字数が足りないときは、運営の描写を部品より優先する", () => {
  const description = "botたんが両手を上げて喜んでいる。友だちをまるごと応援したいときに使う";
  const parts = made({
    meaning: { ja: "相手の言うことやすることを、何でもまるごと認めて受け入れる言葉だよ。", en: "" },
    usage: { ja: "友だちをまるごと応援したいときに使ってね。", en: "" },
  });
  const { short } = assembleExplanation({
    origin: { ...NONE, hasOrigin: true, kindJa: "決めゼリフ", works: [{ ja: "鋼の絆物語", requested: true }], byOperator: statedOrigin("鋼の絆物語", "") },
    parts, phrase: "全肯定！", characters: [EMOJI_CHARACTERS[0]], operator: { words: "全肯定！", description },
  });
  assert.match(short.ja, /両手を上げて喜んでいるよ。友だちをまるごと応援したいときに使うよ。/);
  assert.match(short.ja, /『鋼の絆物語』の決めゼリフだよ。$/);
});

test("運営の記入が長くても上限を守り、切ってでも入れる", () => {
  const { short, long } = assembleExplanation({
    origin: { ...NONE, hasOrigin: true, byOperator: statedOrigin("あ".repeat(200), "") },
    parts: PARTS,
    phrase: "全肯定！",
    characters: [EMOJI_CHARACTERS[0]],
    operator: { words: "全肯定！", description: "い".repeat(200) },
  });
  for (const [version, text] of [["short", short], ["long", long]] as const)
    for (const lang of ["ja", "en"] as const) assert.ok([...text[lang]].length <= EXPLANATION_LIMITS[version][lang], text[lang]);
  assert.match(short.ja, /^全肯定botたんの「全肯定！」の絵文字だよ。/);
  assert.match(short.ja, /元ネタは、あ+/);
});

// :trap_card: の運営指定（2026-12-22 の指摘）。絵柄・使う場面にもう作品名が入っている。
const TRAP_DESCRIPTION = "遊戯王の罠カードのアイコン。誰かに罠を仕掛けたいときや、お邪魔したいときに使う";
const TRAP_ORIGIN: PartsOrigin = {
  ...NONE,
  hasOrigin: true,
  works: [{ ja: "遊戯王", en: "Yu-Gi-Oh!", requested: true }],
  byOperator: statedOrigin("遊戯王", ""),
};
const TRAP_PARTS = made({
  meaning: { ja: "相手に罠を仕掛けたことを表す絵文字だよ。", en: "It shows you've set a trap for someone." },
  usage: { ja: "友だちにちょっかいを出したいときに使ってね。", en: "Use it when you want to tease a friend, like a Yu-Gi-Oh! trap card." },
  comment: { ja: "わたしも仕掛けてみたいな！", en: "I want to set one too!" },
});
const count = (text: string, word: RegExp) => text.match(new RegExp(word, "g"))?.length ?? 0;

test("絵柄・使う場面に元ネタの作品名がもう入っていれば、元ネタの文を重ねない（:trap_card:）", () => {
  const { short, long } = assembleExplanation({
    origin: TRAP_ORIGIN,
    parts: TRAP_PARTS,
    phrase: "",
    operator: { description: TRAP_DESCRIPTION, origin: "遊戯王" },
  });
  for (const text of [short.ja, long.ja]) {
    assert.match(text, /遊戯王の罠カードのアイコンだよ。/);
    assert.equal(count(text, /遊戯王/), 1, text);
    assert.doesNotMatch(text, /元ネタ/);
  }
  // 英語は作品名の書き方が違っても（遊戯王 / Yu-Gi-Oh!）、使う場面で言っていれば重ねない。
  for (const text of [short.en, long.en]) {
    assert.equal(count(text, /Yu-?Gi-?Oh/i), 1, text);
    assert.doesNotMatch(text, /comes from/);
  }
  // 記号や空白を省いた書き方（Yugioh）でも同じ。
  const loose = made({ ...TRAP_PARTS, usage: { ...TRAP_PARTS.usage, en: "Use it like a Yugioh trap card to tease a friend." } });
  assert.doesNotMatch(
    assembleExplanation({ origin: TRAP_ORIGIN, parts: loose, phrase: "", operator: { description: TRAP_DESCRIPTION } }).short.en,
    /comes from/,
  );
});

test("作品名を英語の文で言っていなければ、英語だけ元ネタの文を残す", () => {
  const parts = made({ ...TRAP_PARTS, usage: { ...TRAP_PARTS.usage, en: "Use it when you want to tease a friend." } });
  const { short } = assembleExplanation({ origin: TRAP_ORIGIN, parts, phrase: "", operator: { description: TRAP_DESCRIPTION } });
  assert.equal(count(short.ja, /遊戯王/), 1, short.ja);
  assert.match(short.en, /It comes from Yu-Gi-Oh!/);
});

test("絵柄・使う場面に作品名が無ければ、これまでどおり元ネタの文を入れる", () => {
  const description = "罠カードのアイコン。誰かに罠を仕掛けたいときや、お邪魔したいときに使う";
  const parts = made({ ...TRAP_PARTS, usage: { ...TRAP_PARTS.usage, en: "Use it when you want to tease a friend." } });
  const { short, long } = assembleExplanation({ origin: TRAP_ORIGIN, parts, phrase: "", operator: { description, origin: "遊戯王" } });
  for (const text of [short.ja, long.ja]) assert.match(text, /『遊戯王』が元ネタだよ。/);
  for (const text of [short.en, long.en]) assert.match(text, /It comes from Yu-Gi-Oh!/);
  // 描写が無いときも同じ。
  assert.match(assembleExplanation({ origin: TRAP_ORIGIN, parts, phrase: "" }).short.ja, /『遊戯王』が元ネタだよ。/);
});

test("元ネタの文が種類（セリフなど）を足すときは、作品名が出ていても残す", () => {
  const { short } = assembleExplanation({
    origin: { ...TRAP_ORIGIN, kindJa: "決めゼリフ", byOperator: statedOrigin("遊戯王の決めゼリフ", "") },
    parts: TRAP_PARTS,
    phrase: "",
    operator: { description: TRAP_DESCRIPTION },
  });
  assert.match(short.ja, /『遊戯王』の決めゼリフだよ。/);
  assert.match(short.en, /It's a signature line from Yu-Gi-Oh!/);
});

test("名前を取り出せなかった運営の元ネタも、書き方の違い（括弧・前置き・空白）を除いて重なりを見る", () => {
  const origin: PartsOrigin = { ...NONE, hasOrigin: true };
  for (const note of ["遊戯王", "「遊戯王」", "《遊戯王》", " 遊戯王。 ", "元ネタは遊戯王", "元ネタ：遊☆戯☆王"]) {
    const { short } = assembleExplanation({
      origin: { ...origin, byOperator: statedOrigin(note, "") },
      parts: TRAP_PARTS,
      phrase: "",
      operator: { description: TRAP_DESCRIPTION, origin: note },
    });
    assert.doesNotMatch(short.ja, /元ネタ/, note);
  }
  // 描写に無いことまで書いた元ネタは残す。原文が渡されなければ、重なりは分からないので残す。
  for (const [note, given] of [["遊戯王のアニメ版", "遊戯王のアニメ版"], ["遊戯王", undefined]] as const) {
    const { short } = assembleExplanation({
      origin: { ...origin, byOperator: statedOrigin(note, "") },
      parts: TRAP_PARTS,
      phrase: "",
      operator: { description: TRAP_DESCRIPTION, ...(given ? { origin: given } : {}) },
    });
    assert.match(short.ja, /元ネタは、/, note);
  }
});

test("1文字の名前や空の元ネタでは、重なりとみなさない", () => {
  assert.equal(originAlreadyTold({ ...NONE, hasOrigin: true, works: [{ ja: "王" }] }, "遊戯王の罠カード"), false);
  assert.equal(originAlreadyTold({ ...NONE, hasOrigin: true, byOperator: statedOrigin("「」", "") }, "遊戯王", "「」"), false);
  assert.equal(originAlreadyTold({ ...NONE, hasOrigin: true, byOperator: statedOrigin("  ", "") }, "遊戯王", "  "), false);
  assert.equal(originAlreadyTold(NONE, "遊戯王"), false);
  assert.equal(originAlreadyTold(TRAP_ORIGIN, "遊☆戯☆王のカード"), true);
});

test("運営が元ネタに書いた作品名が描写にあれば、書いた解説にも元ネタの文を重ねない", async (t) => {
  mockOllama(t, [
    {
      characters: [],
      meaning_ja: TRAP_PARTS.meaning.ja,
      meaning_en: TRAP_PARTS.meaning.en,
      usage_ja: "遊戯王の罠カードのアイコンで、友だちにちょっかいを出したいときに使ってね。",
      usage_en: "It's a Yu-Gi-Oh! trap card icon. Use it when you want to tease a friend.",
      comment_ja: TRAP_PARTS.comment.ja,
      comment_en: TRAP_PARTS.comment.en,
    },
  ]);
  const origin: EmojiOrigin = { ...ORIGIN, works: [{ ja: "遊戯王", en: "Yu-Gi-Oh!", evidence: [], requested: true }], byOperator: statedOrigin("遊戯王", "") };
  const result = await write(origin, "", { name: ":trap_card:", hint: "遊戯王", description: TRAP_DESCRIPTION });
  for (const lang of ["ja", "en"] as const)
    for (const text of [result.short[lang], result.long[lang]]) {
      assert.equal(count(text, lang === "ja" ? /遊戯王/ : /Yu-Gi-Oh/), 1, text);
      assert.doesNotMatch(text, /元ネタ|comes from/);
    }
});

test("形が壊れたときと、意味・使う場面が欠けたときだけ1回やり直し、書けた欄を合わせて組み立てる", async (t) => {
  const bodies = mockOllama(t, ["not json", REPLY, { ...REPLY, usage_en: "" }, "null"]);
  const retried = await write(YUGIOH, "城之内ファイヤー");
  assert.deepEqual(retried.long, LONG);
  assert.equal(retried.sources.attempts, 2);
  const partial = await write(YUGIOH, "城之内ファイヤー");
  assert.equal(partial.short.ja, SHORT.ja);
  assert.equal(partial.short.en, `${MEANING.en} It's a line by Jonouchi in Yu-Gi-Oh!`);
  assert.equal(partial.sources.attempts, 2);
  assert.equal(bodies.length, 4);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assembleExplanation,
  EXPLANATION_LIMITS,
  filterParts,
  meaningNote,
  originSentence,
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
  usage_ja: "気合いを入れて全力でいくときに使ってね。",
  usage_en: "Use it when you go all out!",
  comment_ja: "わたしも燃えちゃう！",
  comment_en: "I get fired up too!",
};
const LONG = {
  ja: "『遊戯王』の城之内のセリフだよ。気合いを入れて全力でいくときに使ってね。わたしも燃えちゃう！",
  en: "It's a line by Jonouchi in Yu-Gi-Oh! Use it when you go all out! I get fired up too!",
};
const SHORT = {
  ja: "『遊戯王』の城之内のセリフだよ。気合いを入れて全力でいくときに使ってね。",
  en: "It's a line by Jonouchi in Yu-Gi-Oh! Use it when you go all out!",
};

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

test("短い版は元ネタ＋使う場面、長い版はひとことも足す。生成は1回で、結果の形は公開済みと同じ", async (t) => {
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

test("裏の取れていない名前・絵柄の決めつけ・由来の言い切りは、その文だけ外して残りを公開する", async (t) => {
  mockOllama(t, [
    {
      usage_ja: "海馬瀬人に勝ちたいときに使ってね。全力でいくときに使ってね。",
      usage_en: "Use it when Lava Golem attacks. Use it when you go all out!",
      comment_ja: "この猫みたいに叫んじゃうよ。",
      comment_en: "It originated on a TV show.",
    },
  ]);
  const result = await write(YUGIOH, "城之内ファイヤー");
  assert.deepEqual(result.long, {
    ja: "『遊戯王』の城之内のセリフだよ。全力でいくときに使ってね。",
    en: "It's a line by Jonouchi in Yu-Gi-Oh! Use it when you go all out!",
  });
  assert.deepEqual(result.sources.droppedParts, [
    "usage_ja:unverified-name", "usage_en:unverified-name", "comment_ja:appearance", "comment_en:origin-claim",
  ]);
});

test("部品が全部外れても公開できる文になる", async (t) => {
  mockOllama(t, [
    { usage_ja: "海馬瀬人だよ。", usage_en: "It is Lava Golem.", comment_ja: "わたしも好き！", comment_en: "I love it!" },
  ]);
  const { works: _works, ...rest } = YUGIOH;
  const result = await write({ ...rest, works: [], people: [], kindJa: "" }, "俺のターン");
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
  assert.equal(result.short.ja, REPLY.usage_ja);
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
  assert.equal(result.short.ja, "「お願いします」と頼みたいときに使います。");
  assert.equal(result.sources.droppedParts, undefined);
});

test("「大器晩成」型：英語版に Chinese のような普通の大文字語があっても公開する", async (t) => {
  const usage_en = "This old Chinese saying means great talents take time. Use it to cheer on a late bloomer!";
  mockOllama(t, [{ ...REPLY, usage_en }]);
  const result = await write({ ...ORIGIN, kindJa: "四字熟語" }, "大器晩成", { name: ":taikibansei:" });
  assert.equal(result.short.en, `It's a four-character Japanese idiom. ${usage_en}`);
  assert.equal(result.sources.droppedParts, undefined);
});

test("言葉や裏の取れた名前の一部が、書いてはいけない名前と同じでも外さない", () => {
  const parts: EmojiParts = {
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

test("長さは保存形式の上限だけを守り、ひとことの後ろから文の単位で落とす", () => {
  assert.deepEqual(EXPLANATION_LIMITS, { short: { ja: 100, en: 260 }, long: { ja: 140, en: 400 } });
  const usage = { ja: `${"あ".repeat(59)}。${"い".repeat(39)}。`, en: "Use it." };
  const parts = { usage, comment: { ja: `${"う".repeat(24)}。${"え".repeat(24)}。`, en: "I like it." } };
  const { short, long } = assembleExplanation({ ja: "四字熟語だよ。", en: "It's slang." }, parts, "言葉");
  assert.equal(short.ja, `四字熟語だよ。${"あ".repeat(59)}。`);
  assert.equal(long.ja, `四字熟語だよ。${usage.ja}${"う".repeat(24)}。`);
  assert.equal(long.en, "It's slang. Use it. I like it.");
  // 1文だけで上限を超える部品は外す。
  const huge = { usage: { ja: `${"あ".repeat(200)}。`, en: "Use it." }, comment: { ja: "", en: "" } };
  assert.equal(assembleExplanation({ ja: "", en: "" }, huge, "言葉").short.ja, "「言葉」と伝えたいときに使ってね。");
});

test("形が壊れたときだけ1回やり直し、それでも壊れていれば書けた部品だけで組み立てる", async (t) => {
  const bodies = mockOllama(t, ["not json", REPLY, { ...REPLY, usage_en: "" }, "null"]);
  const retried = await write(YUGIOH, "城之内ファイヤー");
  assert.deepEqual(retried.long, LONG);
  assert.equal(retried.sources.attempts, 2);
  const partial = await write(YUGIOH, "城之内ファイヤー");
  assert.equal(partial.short.ja, SHORT.ja);
  assert.equal(partial.short.en, "It's a line by Jonouchi in Yu-Gi-Oh!");
  assert.equal(partial.sources.attempts, 2);
  assert.equal(bodies.length, 4);
});

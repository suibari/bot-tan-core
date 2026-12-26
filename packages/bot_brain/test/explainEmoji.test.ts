import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  englishNameBefore,
  gatherEmojiEvidence,
  mentionsPhrase,
  phraseMatchesName,
  quotesPhrase,
  verifyName,
  verifyOrigin,
  withEnglishTitles,
  type EmojiEvidence,
  type EmojiOrigin,
} from "../src/ai/explainEmoji.js";
import { originSentence } from "../src/ai/emojiParts.js";
import { romajiToHiragana } from "../src/ai/romajiKana.js";

const evidence = (id: number, url: string, title: string, snippet: string): EmojiEvidence => ({
  id,
  title,
  url,
  domain: new URL(url).hostname.replace(/^www\./, ""),
  snippet,
  kind: "web",
  query: "q",
});

/** 城之内ファイヤーの根拠（2026-12-21 に Exa lite で実際に返った結果を短くしたもの）。 */
const JOUNOUCHI = [
  evidence(1, "https://w.atwiki.jp/yugioh2ch/pages/1.html", "城之内ファイヤー - 遊戯王＠2ch辞典", "城之内が勝手に名付けた《溶岩魔神ラヴァ・ゴーレム》の攻撃名。"),
  evidence(2, "https://twicomi.com/manga/1", "遊戯王の漫画読んでたら、マリクvs城之内のところで名言「城之内ファイヤー」", "遊戯王の漫画読んでたら（Yu-Gi-Oh! の Jonouchi）"),
  evidence(3, "https://example.com/unrelated", "遊戯王の新弾情報", "城之内とは関係のない記事"),
];

const ORIGIN_DRAFT = {
  hasOrigin: true,
  summaryJa: "城之内が勝手に名付けた溶岩魔神ラヴァ・ゴーレムの攻撃名。",
  summaryEn: "An attack name Jonouchi made up.",
  kindJa: "カードゲーム漫画のセリフ",
  kindEn: "a line from a card-game manga",
};

test("表記の照合は、カタカナ・ひらがな・小書き・記号・ア/ヤ程度の揺れを許す", () => {
  assert.equal(mentionsPhrase("城之内ファイアー！の元ネタ", "城之内ファイヤー"), true);
  assert.equal(mentionsPhrase("「スゴ味」があるッ！", "スゴ味があるッ！"), true);
  assert.equal(mentionsPhrase("遊戯王の新弾情報", "城之内ファイヤー"), false);
});

test("名前のローマ字をかなに戻し、英単語は元のまま残す", () => {
  assert.equal(romajiToHiragana("oregagandamuda-3"), "おれががんだむだ");
  assert.equal(romajiToHiragana("jounouchi_fire"), "じょうのうち fire");
  assert.equal(romajiToHiragana("attouteki_kansha"), "あっとうてき かんしゃ");
  // 画像の誤読（俺が神だ）は名前の読みと合わない。
  assert.equal(phraseMatchesName("おれがかみだ", ":oregagandamuda-3:"), false);
  assert.equal(phraseMatchesName("おれががんだむだ", ":oregagandamuda-3:"), true);
});

test("元ネタの門：名前と言葉が同じページにあれば1件で通り、別々のページに分かれていれば通らない", () => {
  assert.deepEqual(verifyName("遊戯王", "城之内ファイヤー", JOUNOUCHI), [1, 2]);
  // 辞書系でないサイトでも、1ページで足りる。言葉に触れていない根拠（3）は数えない。
  assert.deepEqual(verifyName("遊戯王", "城之内ファイヤー", [JOUNOUCHI[0], JOUNOUCHI[2]]), [1]);
  assert.equal(verifyName("遊戯王", "城之内ファイヤー", [JOUNOUCHI[2]]), undefined);
  // 検索結果の題名だけに両方があってもよい（:aigami_kawaii: 型）。表記の揺れは正規化して合わせる。
  const aigami = evidence(1, "https://example.com/a", "遊戯王 藍神「お前ホント可愛いなァ…」", "");
  assert.deepEqual(verifyName("遊☆戯☆王", "お前ほんと可愛いなぁ〜！", [aigami]), [1]);
  // 言葉の中にだけ出てくる名前は、作品の話か分からない。
  const gundam = evidence(1, "https://example.com/g", "「俺がガンダムだ」の使い方", "便利な言葉。");
  assert.equal(verifyName("ガンダム", "俺がガンダムだ", [gundam]), undefined);
});

test("元ネタの門：短い言葉は、別の言葉の一部として出てくるページを数えない", () => {
  const eru = evidence(1, "https://dic.pixiv.net/a/e", "大丈夫だ、問題ない", "『エルシャダイ』のセリフ。");
  assert.equal(verifyName("エルシャダイ", "大丈夫", [eru]), undefined);
  assert.equal(quotesPhrase("「おけまる」は磯丸水産の…", "おけ"), false);
  assert.equal(quotesPhrase("『ぼっち・ざ・ろっく！』のぼっちちゃん", "ぼったんいぎょ"), false);
  for (const text of ["「大丈夫」の意味", "大丈夫とは", "【大丈夫】"]) assert.equal(quotesPhrase(text, "大丈夫"), true, text);
});

test("元ネタの門：辞書系サイトでは、長い言葉の表記の揺れをもっと許す", () => {
  const text = "ジョジョの奇妙な冒険のブチャラティの「スゴ味があるんやで」";
  const page = (url: string) => [evidence(1, url, "凄み", text)];
  assert.deepEqual(verifyName("ジョジョの奇妙な冒険", "スゴ味があるんだッ", page("https://dic.pixiv.net/a/x")), [1]);
  assert.equal(verifyName("ジョジョの奇妙な冒険", "スゴ味があるんだッ", page("https://blog.example/x")), undefined);
});

test("種類は、検索結果のページに書かれているときだけ使う。運営が書いた種類は確かめない", () => {
  const page = (snippet: string) => [evidence(1, "https://example.com/a", "城之内ファイヤー 遊戯王", snippet)];
  const draft = { ...ORIGIN_DRAFT, works: [{ ja: "遊戯王" }], people: [] };
  const kind = (snippet: string, hinted = {}) => verifyOrigin(draft, "城之内ファイヤー", page(snippet), hinted);
  assert.equal(originSentence(kind("名言として有名")).ja, "『遊戯王』のセリフだよ。");
  assert.equal(originSentence(kind("2004年の話")).ja, "『遊戯王』が元ネタだよ。");
  assert.equal(originSentence(kind("2004年の話", { kindConfirmed: true })).ja, "『遊戯王』のセリフだよ。");
});

test("裏の取れない作品名は捨て、その名前を含む説明も渡さない", () => {
  const origin = verifyOrigin(
    {
      ...ORIGIN_DRAFT,
      summaryJa: "『遊戯王デュエルモンスターズGX』のセリフ。",
      works: [{ ja: "遊戯王デュエルモンスターズGX", en: "Yu-Gi-Oh! GX" }],
      people: [{ ja: "城之内", en: "Jonouchi" }],
    },
    "城之内ファイヤー",
    JOUNOUCHI,
  );
  assert.deepEqual(origin.works, []);
  assert.ok(origin.rejected.includes("遊戯王デュエルモンスターズGX"));
  assert.equal(origin.summaryJa, "");
  assert.equal(origin.people[0].ja, "城之内");
});

test("長い題名は区切りの前の部分で裏を取る（ジョジョの奇妙な冒険 第五部 黄金の風）", () => {
  const origin = verifyOrigin(
    { ...ORIGIN_DRAFT, works: [{ ja: "ジョジョの奇妙な冒険 第五部 黄金の風" }], people: [] },
    "スゴ味があるッ！",
    [
      evidence(1, "https://scrapbox.io/a", "凄み", "元ネタはジョジョの奇妙な冒険の第五部「黄金の風」。ブチャラティが『スゴ味』があるッ！と言った"),
      evidence(2, "https://otaku-english.com/b", "【ジョジョ】英語で「スゴ味があるッ！」は？", "『ジョジョの奇妙な冒険 黄金の風』"),
    ],
  );
  assert.equal(origin.works[0]?.ja, "ジョジョの奇妙な冒険");
});

test("検索は「表記 元ネタ」を1回。表記に触れた結果が無いときだけ2回目、Wikipedia の失敗では止めない", async () => {
  const web = mock.fn(async (query: string) =>
    query.endsWith("元ネタ")
      ? [{ title: "無関係", url: "https://a.example/1", snippet: "別の話" }]
      : [{ title: "オワタとは", url: "https://dic.nicovideo.jp/a/owata", snippet: "オワタ" }],
  );
  const wikipedia = mock.fn(async () => {
    throw new Error("down");
  });
  const once = await gatherEmojiEvidence("オワタ", { web, wikipedia }, 1);
  assert.equal(once.webSearches, 1);
  const twice = await gatherEmojiEvidence("オワタ", { web, wikipedia }, 2);
  assert.equal(twice.webSearches, 2);
  assert.deepEqual(twice.queries, ["オワタ 元ネタ", "オワタ", "wikipedia:オワタ"]);
  assert.equal(twice.evidence.length, 2);
  // Web 検索の失敗は上へ返す（作品名の裏取りができない状態では書かない）。
  await assert.rejects(
    gatherEmojiEvidence(
      "オワタ",
      {
        web: async () => {
          throw new Error("429");
        },
        wikipedia,
      },
      1,
    ),
    /429/,
  );
});

test("英語名は英語版 Wikipedia の抜粋で日本語名の直前に括弧で並ぶものだけを採る", async () => {
  assert.equal(
    englishNameBefore("Yu-Gi-Oh! (Japanese: 遊☆戯☆王, Hepburn: Yū Gi Ō) is a Japanese manga", "遊☆戯☆王"),
    "Yu-Gi-Oh!",
  );
  assert.equal(
    englishNameBefore("Mobile Suit Gundam 00 (Japanese: 機動戦士ガンダム00（ダブルオー）, Hepburn)", "機動戦士ガンダム00"),
    "Mobile Suit Gundam 00",
  );
  assert.equal(
    englishNameBefore("JoJo's Bizarre Adventure (Japanese: ジョジョの奇妙な冒険, Hepburn: JoJo)", "ジョジョの奇妙な冒険"),
    "JoJo's Bizarre Adventure",
  );
  // 前方一致の別作品（遊戯王デュエルモンスターズ）は採らない。
  assert.equal(
    englishNameBefore("released as Pyramid of Light (Japanese: 遊戯王デュエルモンスターズ 光のピラミッド)", "遊戯王"),
    undefined,
  );
  assert.equal(
    englishNameBefore(
      "Pyramid of Light (Japanese: 遊戯王デュエルモンスターズ 光のピラミッド)",
      "遊戯王デュエルモンスターズ",
    ),
    undefined,
  );
  assert.equal(englishNameBefore("April 22, 2025. 遊戯王 遊戯王スナック", "遊戯王"), undefined);
  assert.equal(englishNameBefore("Yu-Gi-Oh! (Japanese: 遊☆戯☆王, Hepburn: Yū Gi Ō)", "遊戯王"), "Yu-Gi-Oh!");

  const origin: EmojiOrigin = {
    hasOrigin: true,
    summaryJa: "",
    summaryEn: "",
    kindJa: "",
    kindEn: "",
    works: [{ ja: "遊☆戯☆王" }],
    people: [{ ja: "城之内克也", en: "Katsuya Jonouchi" }],
    rejected: ["Yu-Gi-Oh!", "Yugioh GX"],
  };
  const queried: string[] = [];
  const filled = await withEnglishTitles(origin, {
    web: async () => [],
    wikipedia: async (query, language) => {
      queried.push(`${language}:${query}`);
      return [{ title: "Yu-Gi-Oh!", url: "https://en.wikipedia.org/wiki/Yu-Gi-Oh!", snippet: "Yu-Gi-Oh! (Japanese: 遊☆戯☆王, Hepburn: Yū Gi Ō)" }];
    },
  });
  assert.equal(filled.works[0].en, "Yu-Gi-Oh!");
  // 人物は英語版 Wikipedia を引かない（根拠にある英語表記だけを使う）。
  assert.equal(filled.people[0].en, "Katsuya Jonouchi");
  assert.deepEqual(queried, ["en:遊☆戯☆王"]);
  assert.deepEqual(filled.rejected, ["Yugioh GX"]);
  // 記事の題名だけでは英語名にしない（抜粋に日本語名が出るだけの別の記事がある）。
  const byTitle = await withEnglishTitles(
    { ...origin, works: [{ ja: "サンテFX" }], people: [], rejected: [] },
    {
      web: async () => [],
      wikipedia: async () => [
        { title: "Sakanaquarium Hikari Online", url: "u", snippet: "live album. サンテFX のCMで" },
      ],
    },
  );
  assert.equal(byTitle.works[0].en, undefined);
  const person = await withEnglishTitles(
    { ...origin, works: [], people: [{ ja: "イーノック" }], rejected: [] },
    {
      web: async () => [],
      wikipedia: async () => [{ title: "El Shaddai", url: "u", snippet: "Yukari Tamura Enoch (イーノック, Īnokku)" }],
    },
  );
  assert.equal(person.people[0].en, undefined);
  // 失敗しても英語名なしで続ける。
  const failed = await withEnglishTitles(origin, {
    web: async () => [],
    wikipedia: async () => {
      throw new Error("down");
    },
  });
  assert.equal(failed.works[0].en, undefined);
});

test("元ネタがあると言っても名前も説明も確かめられなければ、元ネタなしとして扱う", () => {
  const origin = verifyOrigin(
    { ...ORIGIN_DRAFT, summaryJa: "掲示板の顔文字が元ネタ", works: [{ ja: "遊戯王GX" }], people: [] },
    "俺とお前で超融合",
    [evidence(1, "https://example.com/a", "雑談", "関係ない話")],
  );
  assert.equal(origin.hasOrigin, false);
  assert.equal(origin.unconfirmed, true);
});

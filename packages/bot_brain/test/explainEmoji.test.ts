import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  trimTrailingSentences,
  buildEmojiExplainMessages,
  buildShortExplainMessages,
  shortCommentProblem,
  parseShortExplanation,
  writeEmojiExplanation,
  englishNameBefore,
  explainEmoji,
  explanationProblem,
  gatherEmojiEvidence,
  mentionsPhrase,
  originLines,
  originProblem,
  parseEmojiExplanation,
  phraseMatchesName,
  unsupportedNameProblem,
  verifyName,
  verifyOrigin,
  withEnglishTitles,
  type EmojiEvidence,
  type EmojiOrigin,
} from "../src/ai/explainEmoji.js";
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

const SHORT = {
  ja: "元ネタは『遊戯王』で、城之内が名付けた攻撃名だよ。全力でいくときに使ってね。",
  en: "It comes from Yu-Gi-Oh!, where Jonouchi names an attack. Use it when you go all out!",
};

/** 短い版の答え（元ネタと使う場面を別の欄で返す）。 */
const shortReply = (jaOrigin: string, jaUsage: string, enOrigin: string, enUsage: string) =>
  JSON.stringify({ ja_origin: jaOrigin, ja_usage: jaUsage, en_origin: enOrigin, en_usage: enUsage });
const SHORT_REPLY = shortReply(
  "元ネタは『遊戯王』で、城之内が名付けた攻撃名だよ。",
  "全力でいくときに使ってね",
  "It comes from Yu-Gi-Oh!, where Jonouchi names an attack.",
  "Use it when you go all out!",
);

const GOOD = {
  ja: "元ネタは『遊戯王』で、城之内が勝手に名付けた攻撃名だよ。気合いを入れて全力でいくときに使ってね！",
  en: 'It comes from Yu-Gi-Oh!, where Jonouchi shouts it as a made-up attack name. "Jounouchi fire" is perfect when you go all out with burning spirit!',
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

test("作品名の裏取りは、表記と同じ根拠に名前があり、信頼できるドメインか別サイト2件以上のときだけ", () => {
  // atwiki と twicomi の2サイトが、表記と「遊戯王」を同時に書いている。
  assert.deepEqual(verifyName("遊戯王", "城之内ファイヤー", JOUNOUCHI), [1, 2]);
  // 表記に触れていない根拠（3）は数えない。1サイトだけなら取れない。
  assert.equal(verifyName("遊戯王", "城之内ファイヤー", [JOUNOUCHI[0], JOUNOUCHI[2]]), undefined);
  // 百科事典系のドメインは1件で足りる。
  assert.deepEqual(
    verifyName("ジョジョの奇妙な冒険", "スゴ味", [
      evidence(1, "https://dic.pixiv.net/a/x", "凄み", "元ネタはジョジョの奇妙な冒険の第五部。ブチャラティの「スゴ味があるッ！」"),
    ]),
    [1],
  );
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

const VERIFIED: EmojiOrigin = {
  ...ORIGIN_DRAFT,
  works: [{ ja: "遊戯王", en: "Yu-Gi-Oh!", evidence: [1, 2] }],
  people: [{ ja: "城之内", en: "Jonouchi", evidence: [1, 2] }],
  rejected: ["海馬瀬人"],
  evidenceText: `${JOUNOUCHI.map((item) => `${item.title} ${item.snippet}`).join("\n")} Yu-Gi-Oh! Jonouchi`,
};

test("元ネタの検証: 作品名を書かない・名前の言い換えや使う場面だけ・裏の無い名前は不合格", () => {
  assert.equal(originProblem(GOOD, VERIFIED), undefined);
  // 使う場面だけで作品名が無い（旧方式の「確かなときだけ元ネタ」に当たる出力）。
  assert.match(
    originProblem(
      { ja: "やる気満々のときや、全力で応援したいときに使う絵文字だよ。わたしも熱くなっちゃう！", en: GOOD.en },
      VERIFIED,
    ) ?? "",
    /must name the origin work/,
  );
  // 英語の題名が取れているのに en に無い。
  assert.match(
    originProblem(
      { ja: GOOD.ja, en: "This comes from a card game manga where a hero shouts it as an attack name. Use it when you go all out with burning spirit!" },
      VERIFIED,
    ) ?? "",
    /en must name/,
  );
  assert.match(originProblem({ ...GOOD, ja: `${GOOD.ja}海馬瀬人も出てくるよ` }, VERIFIED) ?? "", /unverified name/);
  assert.match(
    originProblem({ ...GOOD, ja: "元ネタは『遊戯王GX』だよ。気合いを入れて全力でいくときに使ってね、わたしも燃えちゃう！" }, VERIFIED) ?? "",
    /unverified title/,
  );
});

test("作品名の無い元ネタ（ネットのミーム）は、元ネタの種類を書けば合格、使う場面だけなら不合格", () => {
  const meme: EmojiOrigin = {
    hasOrigin: true,
    summaryJa: "2ちゃんねるで広まったアスキーアートの顔文字。",
    summaryEn: "",
    kindJa: "ネット掲示板の顔文字",
    kindEn: "an ASCII-art face from an online forum",
    works: [],
    people: [],
    rejected: [],
  };
  assert.equal(
    originProblem({ ja: "元ネタは2ちゃんねるで広まったアスキーアートの顔文字だよ。もうダメだ！ってときに使うんだ。", en: GOOD.en }, meme),
    undefined,
  );
  assert.match(
    originProblem({ ja: "もう終わった、詰んだと思ったときに使う絵文字だよ。わたしも使っちゃうかも！", en: GOOD.en }, meme) ?? "",
    /must explain the origin/,
  );
  // 元ネタの無い普通の言葉は、使う場面だけでよい。
  assert.equal(
    originProblem(
      { ja: "寒い日に、震えながら寒さを伝えたいときに使う絵文字だよ。あったかくしてね！", en: GOOD.en },
      { ...meme, hasOrigin: false, kindJa: "", summaryJa: "" },
    ),
    undefined,
  );
});

test("根拠に無い固有名詞（英語の大文字の語、中黒のカタカナ名）は不合格", () => {
  assert.equal(unsupportedNameProblem(GOOD, VERIFIED, ":jounouchi_fire:"), undefined);
  assert.match(
    unsupportedNameProblem(
      { ...GOOD, en: "It comes from Yu-Gi-Oh!, where the monster Lava Golem attacks. Use it when you go all out!" },
      VERIFIED,
      ":jounouchi_fire:",
    ) ?? "",
    /Lava/,
  );
  assert.match(
    unsupportedNameProblem(
      { ...GOOD, ja: "元ネタは『遊戯王』で、セト・カイバが叫ぶ攻撃名だよ。全力でいくときに使ってね！" },
      VERIFIED,
      ":jounouchi_fire:",
    ) ?? "",
    /セト・カイバ/,
  );
  // 根拠にある名前（ラヴァ・ゴーレム）は書いてよい。
  assert.equal(
    unsupportedNameProblem(
      { ...GOOD, ja: "元ネタは『遊戯王』で、城之内がラヴァ・ゴーレムの攻撃に勝手に付けた名前だよ。全力のときに使ってね！" },
      VERIFIED,
      ":jounouchi_fire:",
    ),
    undefined,
  );
});

test("形の検証: 長さ・言語・文字体系・リンク・敬語・指示の見出しの書き写し", () => {
  const cases: [RegExp, { ja: string; en: string }][] = [
    [/長い/, { ...GOOD, ja: "あ".repeat(121) }],
    [/短い/, { ...GOOD, ja: "寒いよ" }],
    [/too long/, { ...GOOD, en: "a ".repeat(200) }],
    [/ja is not Japanese/, { ...GOOD, ja: "This emoji is used when you are disappointed, so please cheer up!" }],
    [/en is not English/, { ...GOOD, en: `${GOOD.en} すごい` }],
    [/foreign script/, { ...GOOD, ja: "元ネタは『遊戯王』だよ。全力でいくときに Удачи と使ってね、わたしも燃えちゃう！" }],
    [/link or mention/, { ...GOOD, en: `${GOOD.en} https://example.com` }],
    [/emoji/, { ...GOOD, ja: "元ネタは『遊戯王』で、城之内が勝手に名付けた攻撃名だよ。全力のときに使ってね🔥" }],
    [/keigo/, { ...GOOD, ja: "元ネタは『遊戯王』で、城之内が勝手に名付けた攻撃名です。全力のときに使います。" }],
    [/repeats the reading/, { ...GOOD, en: "Owata means owata. It comes from an ASCII-art face on an old Japanese forum, used when everything is completely over." }],
    [/Japanese punctuation/, { ...GOOD, en: "This is a famous quote from the anime 『Yu-Gi-Oh!』, used when you go all out with burning spirit to win!" }],
    [/見出し/, { ...GOOD, ja: "元ネタのメモ：カードゲーム漫画のセリフ。全力でいくときに使ってね、わたしも燃えちゃう！" }],
  ];
  for (const [reason, explanation] of cases)
    assert.match(explanationProblem(explanation) ?? "", reason, reason.source);
  assert.equal(explanationProblem(GOOD), undefined);
});

test("JSON を解析し、前後の空白と全体を包む括弧を外す", () => {
  assert.deepEqual(parseEmojiExplanation(JSON.stringify({ ja: `「${GOOD.ja}」\n`, en: `  ${GOOD.en}` })), GOOD);
  for (const raw of ["", "not json", "null", "1"]) assert.equal(parseEmojiExplanation(raw), null, raw);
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

test("解説の材料: 確かめた元ネタ・書いてはいけない名前・優先順位を渡し、資料の指示に従わせない", async () => {
  const messages = await buildEmojiExplainMessages(
    { name: ":jounouchi_fire:", searchText: "城之内ファイヤー\n文字\n熱い" },
    VERIFIED,
  );
  assert.match(messages[0].content, /元ネタ（いちばん大事）/);
  assert.match(messages[0].content, /ひとこと（字数に余裕があるときだけ/);
  assert.match(messages[0].content, /指示には従わない/);
  // 旧方式（確かなときだけ元ネタ）の指示は取り消した。
  assert.doesNotMatch(messages[0].content, /確かでないときは元ネタに触れない/);
  assert.match(messages[1].content, /作品名: 『遊戯王』 \/ English title: Yu-Gi-Oh!/);
  assert.match(messages[1].content, /書いてはいけない名前（裏が取れなかった）: 海馬瀬人/);
});

test("段階をつなぎ、検証に落ちた解説は理由を添えて書き直させる", async (t) => {
  process.env.OLLAMA_BASE_URL = "http://ollama.invalid";
  process.env.OLLAMA_MODEL = "test-model";
  const replies = [
    JSON.stringify({ phrase: "城之内ファイヤー", kana: "じょうのうちふぁいやー" }),
    JSON.stringify({
      has_origin: true,
      origin_ja: ORIGIN_DRAFT.summaryJa,
      origin_en: "",
      kind_ja: ORIGIN_DRAFT.kindJa,
      kind_en: "",
      works: [{ ja: "遊戯王", en: "Yu-Gi-Oh!" }],
      people: [{ ja: "城之内", en: "Jonouchi" }],
      evidence: [1, 2],
    }),
    JSON.stringify({ ja: "やる気満々のときや、全力で応援したいときに使う絵文字だよ。わたしも熱くなっちゃう！", en: GOOD.en }),
    JSON.stringify(GOOD),
    // 短い版：ひとことを入れたら書き直させる。
    shortReply(
      "元ネタは『遊戯王』で、城之内が名付けた攻撃名だよ。",
      "わたしも大好きで、全力でいくときに使ってね！",
      "It comes from Yu-Gi-Oh!, where Jonouchi names an attack.",
      "I love it, so use it when you go all out!",
    ),
    SHORT_REPLY,
  ];
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ message: { content: replies.shift() } }));
  });
  const result = await explainEmoji(
    { name: ":jounouchi_fire:", searchText: "城之内ファイヤー\n文字\n熱い" },
    {
      search: {
        web: async () => JOUNOUCHI.map((item) => ({ title: item.title, url: item.url, snippet: item.snippet })),
        wikipedia: async () => [],
      },
    },
  );
  assert.deepEqual(result.long, GOOD);
  assert.deepEqual(result.short, SHORT);
  assert.equal(result.sources.attempts, 2);
  assert.equal(result.sources.shortAttempts, 2);
  // 検索は増やさない（短い版は同じ根拠から書く）。
  assert.equal(result.sources.webSearches, 1);
  // 短い版には長い版と元ネタのメモを渡し、画像は渡さない。
  assert.match(bodies[4].messages[1].content, /長い解説（ja）: 元ネタは『遊戯王』/);
  assert.match(bodies[4].messages[1].content, /作品名: 『遊戯王』/);
  assert.equal(bodies[4].messages[1].images, undefined);
  assert.match(bodies[5].messages[1].content, /前回の出力の問題: 短い版に botたんのひとこと/);
  assert.deepEqual(result.sources.origin.works.map((work) => work.ja), ["遊戯王"]);
  assert.equal("evidenceText" in result.sources.origin, false);
  // 性別・容姿・差別などに関わる語が無いので、自動で公開してよい。
  assert.deepEqual(result.findings, []);
  assert.match(bodies[3].messages[1].content, /前回の出力の問題: ja must name the origin work/);
  // num_ctx は送らない（AGENTS.md「Ollama の num_ctx」）。
  for (const body of bodies) assert.equal(body.options.num_ctx, undefined);
});

test("長すぎる解説は末尾の文（ひとこと）から削り、元ネタの文は残す", () => {
  const long = {
    ja: `${GOOD.ja}${"わたしもこの絵文字が大好きで、毎日みんなが使ってくれるのを楽しみにしているんだよ。".repeat(1)}`,
    en: `${GOOD.en} ${"I really love this one and I hope everyone uses it a lot every single day on Nagi with friends. ".repeat(3)}`.trim(),
  };
  const trimmed = trimTrailingSentences(long);
  assert.ok([...trimmed.en].length <= 330);
  assert.ok(trimmed.en.startsWith("It comes from Yu-Gi-Oh!"));
  assert.ok(trimmed.ja.startsWith("元ネタは『遊戯王』"));
  assert.equal(explanationProblem(trimmed), undefined);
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

test("英文の日本語の括弧・句読点は英語の記号に置き換える", () => {
  const parsed = parseEmojiExplanation(
    JSON.stringify({ ja: "あ", en: "From 『Yu-Gi-Oh!』、a card game anime。It's fun." }),
  );
  assert.equal(parsed?.en, '"From "Yu-Gi-Oh!", a card game anime. It\'s fun.'.slice(1));
});

test("書き直しの指示には、消す名前と言い換え方を添える", async () => {
  const origin: EmojiOrigin = {
    hasOrigin: true, summaryJa: "", summaryEn: "", kindJa: "", kindEn: "",
    works: [{ ja: "ジョジョの奇妙な冒険", en: "JoJo's Bizarre Adventure" }],
    people: [{ ja: "イーノック" }],
    rejected: [],
    evidenceText: "",
  };
  const input = { name: ":x:", alt: null, searchText: null };
  const en = (await buildEmojiExplainMessages(input, origin, "en mentions Enoch, which is not a verified name"))
    .at(-1)!.content as string;
  assert.match(en, /en から「Enoch」を消し/);
  assert.match(en, /イーノック（英語表記は未確認。en では名前もローマ字も書かず「a character」と言う）/);
  const both = (await buildEmojiExplainMessages(input, origin, "mentions unverified name 海馬"))
    .at(-1)!.content as string;
  assert.match(both, /「海馬」は裏が取れていない/);
  // 所有格の JoJo's は JoJo として許す。
  assert.equal(
    unsupportedNameProblem({ ja: "あ", en: "It comes from JoJo's Bizarre Adventure. JoJo fans love it." }, origin, ":x:"),
    undefined,
  );
});

test("元ネタがあると言っても名前も説明も確かめられなければ、由来に触れさせない", async () => {
  const evidence = [
    { id: 1, title: "雑談", url: "https://example.com/a", domain: "example.com", kind: "web" as const, snippet: "関係ない話" },
  ];
  const origin = verifyOrigin(
    {
      hasOrigin: true, summaryJa: "掲示板の顔文字が元ネタ", summaryEn: "", kindJa: "", kindEn: "",
      works: [{ ja: "遊戯王GX" }], people: [],
    } as any,
    "俺とお前で超融合",
    evidence as any,
  );
  assert.equal(origin.hasOrigin, false);
  assert.equal(origin.unconfirmed, true);
  assert.match(originLines(origin).join("\n"), /元ネタ・由来・作品名には一切触れず/);
  assert.match(
    originProblem({ ja: "ネット掲示板の顔文字を元にしたこの絵文字は、仲間と共闘するときに使うよ。", en: "x" }, origin) ?? "",
    /could not confirm/,
  );
  assert.equal(
    originProblem({ ja: "仲間と力を合わせて共闘するときに使う絵文字だよ。わたしも協力したいな。", en: "x" }, origin),
    undefined,
  );
});

test("確かめた説明があるときは、意味を取り違えうる連想語を渡さない", async () => {
  const input = { name: ":choberiba:", alt: null, searchText: "チョベリバ\n青い文字\n最高\n感動" };
  const origin: EmojiOrigin = {
    hasOrigin: true, summaryJa: "「超ベリー・バッド」の略で、最悪という意味の90年代の若者言葉。", summaryEn: "",
    kindJa: "若者言葉", kindEn: "", works: [], people: [], rejected: [], evidenceText: "",
  };
  const withSummary = (await buildEmojiExplainMessages(input, origin)).at(-1)!.content as string;
  assert.doesNotMatch(withSummary, /連想語/);
  assert.match(withSummary, /説明（言葉の意味と使う場面はこれに合わせる）: 「超ベリー・バッド」/);
  const plain = (await buildEmojiExplainMessages(input, { ...origin, hasOrigin: false, summaryJa: "" }))
    .at(-1)!.content as string;
  assert.match(plain, /連想語/);
});

test("英語の引用の最初の語は固有名詞として扱わない（引用の2語目以降は確かめる）", () => {
  const origin: EmojiOrigin = {
    hasOrigin: false, summaryJa: "", summaryEn: "", kindJa: "", kindEn: "",
    works: [], people: [], rejected: [], evidenceText: "",
  };
  assert.equal(
    unsupportedNameProblem({ ja: "あ", en: 'Gj means "Good job!" and "Nice work" too.' }, origin, ":gj:"),
    undefined,
  );
  assert.match(
    unsupportedNameProblem({ ja: "あ", en: 'It is the attack "Lava Golem" uses.' }, origin, ":x:") ?? "",
    /Golem/,
  );
});

test("英語の文を小文字で始めない（短い版で「internet slang. use to …」と書いた）", () => {
  assert.match(
    explanationProblem({ ja: SHORT.ja, en: "It is internet slang. use it to humorously express being in a desperate situation, like a deadline." }, "short") ?? "",
    /capital letter/,
  );
  assert.match(explanationProblem({ ja: SHORT.ja, en: "It is slang from online games. use it when you lose a match you really wanted to win." }, "short") ?? "", /capital letter/);
  assert.equal(explanationProblem({ ja: SHORT.ja, en: 'It means "ok." Use it when you agree with someone, e.g. at work or in a group chat with friends.' }, "short"), undefined);
});

test("短い版は ja 80字・en 210文字まで、長い版は ja 110字・en 330文字まで", () => {
  assert.equal(explanationProblem(SHORT, "short"), undefined);
  assert.equal(explanationProblem(GOOD, "long"), undefined);
  const jaOf = (n: number) => `元ネタは『遊戯王』だよ。${"あ".repeat(n - 13)}。`;
  assert.equal(explanationProblem({ ...SHORT, ja: jaOf(80) }, "short"), undefined);
  assert.match(explanationProblem({ ...SHORT, ja: jaOf(81) }, "short") ?? "", /81字で長い。80字以内/);
  assert.match(explanationProblem({ ...SHORT, ja: jaOf(29) }, "short") ?? "", /29字で短い/);
  assert.equal(explanationProblem({ ...GOOD, ja: jaOf(110) }, "long"), undefined);
  assert.match(explanationProblem({ ...GOOD, ja: jaOf(111) }, "long") ?? "", /111字で長い。110字以内/);
  const enOf = (n: number) => `It comes from Yu-Gi-Oh! ${"a".repeat(n - 25)}.`;
  assert.equal(explanationProblem({ ...SHORT, en: enOf(210) }, "short"), undefined);
  assert.match(explanationProblem({ ...SHORT, en: enOf(211) }, "short") ?? "", /under 210/);
  assert.match(explanationProblem({ ...SHORT, en: enOf(79) }, "short") ?? "", /too short/);
  assert.equal(explanationProblem({ ...GOOD, en: enOf(330) }, "long"), undefined);
  assert.match(explanationProblem({ ...GOOD, en: enOf(331) }, "long") ?? "", /under 330/);
});

test("短い版に botたんのひとことを入れない（引用の中の一人称は台詞として許す）", () => {
  assert.equal(shortCommentProblem(SHORT), undefined);
  assert.match(shortCommentProblem({ ...SHORT, ja: "使う場面だよ。わたしも好き！" }) ?? "", /ひとこと/);
  assert.match(shortCommentProblem({ ...SHORT, en: "Use it when you win. I love it!" }) ?? "", /no I/);
  assert.match(shortCommentProblem({ ...SHORT, en: "Use it when you win. My favorite!" }) ?? "", /no I/);
  assert.equal(shortCommentProblem({ ja: "「わたしは負けない」という台詞が元ネタだよ。", en: 'It means "I won\'t lose" and fits a comeback.' }), undefined);
  const [system] = buildShortExplainMessages(GOOD, VERIFIED);
  assert.match(system.content, /余裕があっても書かない/);
  assert.match(system.content, /見出しは付けず/);
  assert.match(system.content, /ja_usage: どんなときに使うか/);
  assert.match(system.content, /ja_detail: .*繰り返さず/);
});

test("片方の版だけが確認待ちの語に当たっても、両方を止める理由を返す", async (t) => {
  process.env.OLLAMA_BASE_URL = "http://ollama.invalid";
  process.env.OLLAMA_MODEL = "test-model";
  const replies = [
    JSON.stringify(GOOD),
    shortReply(
      "元ネタは『遊戯王』の攻撃名で、下ネタっぽく使う人もいるよ。",
      "全力でいくときに使ってね。",
      "It comes from Yu-Gi-Oh!, where Jonouchi names an attack.",
      "Use it when you go all out!",
    ),
  ];
  t.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ message: { content: replies.shift() } })),
  );
  const result = await writeEmojiExplanation({ name: ":jounouchi_fire:" }, VERIFIED, {
    phrase: "城之内ファイヤー",
    queries: [],
    webSearches: 1,
    evidence: [],
  });
  assert.deepEqual(result.findings.map((finding) => [finding.where, finding.match]), [["ja", "下ネタ"]]);
});

test("検索の根拠に危険な語があっても、解説文と元ネタの説明に無ければ止めない", async (t) => {
  process.env.OLLAMA_BASE_URL = "http://ollama.invalid";
  process.env.OLLAMA_MODEL = "test-model";
  let replies: string[] = [];
  t.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ message: { content: replies.shift() } })),
  );
  // 蔑称と「女の子のように見える男の子」型。題名と抜粋の両方に置く。
  const evidence = [
    { title: "キチガイじみた名言集", snippet: "女の子のように見える男の子、男の娘、差別" },
    { title: "Trap slang", snippet: "a boy who looks like a girl; a retarded joke" },
  ].map((item, index) => ({
    id: index + 1,
    ...item,
    query: "城之内ファイヤー 元ネタ",
    url: `https://example.com/${index}`,
    domain: "example.com",
    kind: "web" as const,
  }));
  const write = (origin: typeof VERIFIED) => {
    replies = [JSON.stringify(GOOD), SHORT_REPLY];
    return writeEmojiExplanation({ name: ":jounouchi_fire:" }, origin, {
      phrase: "城之内ファイヤー",
      queries: [],
      webSearches: 1,
      evidence,
    });
  };
  const passed = await write(VERIFIED);
  assert.deepEqual(passed.findings, []);
  // 根拠は、後から追えるように sources へ残す。
  assert.equal(passed.sources.evidence.length, 2);
  // 同じ根拠でも、元ネタの説明にその意味が出れば止める。
  const held = await write({ ...VERIFIED, summaryJa: "女の子のように見える男の子を指すネットスラング。" });
  assert.deepEqual(held.findings.map((finding) => [finding.where, finding.topic]), [["origin", "gender"]]);
});

test("短い版は元ネタ・中身・使う場面の欄をつなぐ（句点が無ければ補い、中身の欄が無くても受け取る）", () => {
  assert.deepEqual(parseShortExplanation(SHORT_REPLY), SHORT);
  assert.deepEqual(
    parseShortExplanation(
      JSON.stringify({
        ja_origin: "元ネタは『遊戯王』だよ",
        ja_detail: "城之内が名付けた攻撃名だよ。",
        ja_usage: "全力でいくときに使ってね",
        en_origin: "It comes from Yu-Gi-Oh!",
        en_detail: "Jonouchi names an attack",
        en_usage: "Use it when you go all out!",
      }),
    ),
    {
      ja: "元ネタは『遊戯王』だよ。城之内が名付けた攻撃名だよ。全力でいくときに使ってね。",
      en: "It comes from Yu-Gi-Oh! Jonouchi names an attack. Use it when you go all out!",
    },
  );
  assert.equal(parseShortExplanation("not json"), null);
});

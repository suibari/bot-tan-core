import assert from "node:assert/strict";
import { test } from "node:test";
import { composeExplanationHint, splitExplanationHint } from "@bsky-affirmative-bot/shared-configs";
import {
  explainEmoji,
  gatherEmojiEvidence,
  normalizeForMatch,
  verifyName,
  verifyOrigin,
  type EmojiEvidence,
  type EmojiSearchHit,
} from "../src/ai/explainEmoji.js";
import { coveredByNames, hintAliases, hintNameCandidates, hintQueryTerms } from "../src/ai/emojiHint.js";

const PHRASE = "めいっぱいの祝福をきみに";
const ALIAS = "目一杯の祝福を君に";
const HINT = `機動戦士ガンダム 水星の魔女の最終話「${ALIAS}」。YOASOBI「祝福」`;
const aliases = (hint: string, phrase = PHRASE, own: string[] = []) =>
  hintAliases(hint, phrase, own, normalizeForMatch);

const item = (id: number, url: string, title: string, snippet: string): EmojiEvidence => ({
  id, title, url, domain: new URL(url).hostname, snippet, kind: "web", query: "q",
});

test("ヒントの表記は、漢字とかなの書き分けだけの違いなら別の書き方として認める", () => {
  assert.deepEqual(aliases(HINT), [ALIAS]);
  assert.deepEqual(aliases(ALIAS), [ALIAS]);
  // 絵文字の alt と合うときも認める（言葉決めが alt と違う表記を選んだとき）。
  assert.deepEqual(aliases(ALIAS, "祝福", [PHRASE]), [ALIAS]);
});

test("作品名や、言葉と関係のない語は別の書き方にしない", () => {
  assert.deepEqual(aliases("機動戦士ガンダム 水星の魔女"), []);
  // 漢字だけの作品名は、どんな読みにも当てられるので認めない。
  assert.deepEqual(aliases("呪術廻戦", "ありがとうございます"), []);
  assert.deepEqual(aliases("祝福の歌を君に"), []);
  assert.deepEqual(aliases(PHRASE), []);
});

test("検索に足す言葉は記号・URL・メンションを落とし、短く切る", () => {
  assert.equal(
    hintQueryTerms(`${HINT} https://example.com/a @someone.example`),
    `機動戦士ガンダム 水星の魔女の最終話 ${ALIAS} YOASOBI 祝福`,
  );
  assert.ok([...hintQueryTerms("長い言葉 ".repeat(100))].length <= 80);
  assert.equal([...hintQueryTerms("あ".repeat(500))].length, 80);
});

test("ヒントの名前らしい言葉だけを拾い、ふつうの語は拾わない", () => {
  const names = hintNameCandidates("アニメの名言。銀魂のセリフ", ["銀魂", "ヒントに無い名前"], normalizeForMatch);
  assert.deepEqual(names, ["銀魂", "銀魂のセリフ"]);
  assert.deepEqual(hintNameCandidates("ネットスラングの絵文字です", [], normalizeForMatch), []);
});

test("裏の取れた題名とふつうの語だけの言い方は禁じない", () => {
  const verified = ["機動戦士ガンダム 水星の魔女"];
  assert.equal(coveredByNames("水星の魔女の最終話", verified), true);
  assert.equal(coveredByNames("機動戦士ガンダム", verified), true);
  assert.equal(coveredByNames("水星の魔女のスレッタ", verified), false);
  assert.equal(coveredByNames("YOASOBI", verified), false);
  assert.equal(coveredByNames("最終話", verified), false);
});

test("ヒント付きでは2回目検索を打ち切らない。Web 検索は最大2回のまま", async () => {
  const run = async (hits: EmojiSearchHit[]) => {
    const wiki: string[] = [];
    const result = await gatherEmojiEvidence(
      PHRASE,
      { web: async () => hits, wikipedia: async (query) => (wiki.push(query), []) },
      2,
      { hint: HINT, aliases: [ALIAS] },
    );
    assert.deepEqual(wiki, [ALIAS]);
    return result;
  };
  const missed = await run([{ title: "無関係", url: "https://a.example/1", snippet: "別の話" }]);
  assert.equal(missed.webSearches, 2);
  assert.match(missed.queries[0], /水星の魔女/);
  assert.equal(missed.queries[1], `${ALIAS} 元ネタ`);
  // 1回目に別の書き方へ触れた結果があっても、ヒント付きでは2回目まで引く
  // （1回目は言葉だけに触れて作品名の裏付けにならないことがあるため）。
  const found = await run([{ title: ALIAS, url: "https://a.example/1", snippet: "最終話" }]);
  assert.equal(found.webSearches, 2);
  assert.equal(found.queries[1], `${ALIAS} 元ネタ`);
  // ヒントが無ければ従来どおり、言葉に触れた結果があれば1回で止める。
  const plain = await gatherEmojiEvidence(
    PHRASE,
    {
      web: async () => [{ title: PHRASE, url: "https://a.example/2", snippet: "最終話" }],
      wikipedia: async () => [],
    },
    2,
  );
  assert.equal(plain.webSearches, 1);
});

test("別の書き方で照合しても、必要な根拠の数は変わらない", () => {
  const blog = item(1, "https://blog.example/1", "水星の魔女 感想", `最終話「${ALIAS}」を見た`);
  const other = item(2, "https://other.example.net/1", "水星の魔女 考察", `「${ALIAS}」の意味`);
  const wiki = item(3, "https://ja.wikipedia.org/wiki/x", "機動戦士ガンダム 水星の魔女", `第24話「${ALIAS}」`);
  assert.equal(verifyName("水星の魔女", PHRASE, [wiki]), undefined);
  assert.deepEqual(verifyName("水星の魔女", PHRASE, [wiki], [ALIAS]), [3]);
  assert.equal(verifyName("水星の魔女", PHRASE, [blog], [ALIAS]), undefined);
  assert.deepEqual(verifyName("水星の魔女", PHRASE, [blog, other], [ALIAS]), [1, 2]);
  // 言葉の一部と同じ名前（祝福）は、言葉の外にも書かれていなければ裏が取れたことにしない。
  assert.equal(verifyName("祝福", PHRASE, [wiki], [ALIAS]), undefined);
});

const DRAFT = {
  hasOrigin: true, summaryEn: "", kindJa: "アニメの最終話の題名", kindEn: "", people: [],
};

test("ヒントにしか無い作品名は、モデルが作品名として挙げても、説明にだけ書いても捨てる", () => {
  const unrelated = [item(1, "https://ja.wikipedia.org/wiki/y", "祝福", "祝福とは、幸福を祈ること。")];
  const names = hintNameCandidates("水星の魔女", [], normalizeForMatch);
  for (const works of [[{ ja: "水星の魔女" }], []]) {
    const origin = verifyOrigin(
      { ...DRAFT, summaryJa: "水星の魔女の最終話の題名。祝福とは幸福を祈ること。", works },
      PHRASE,
      unrelated,
      { aliases: [ALIAS], hintNames: names },
    );
    assert.deepEqual(origin.works, []);
    assert.deepEqual(origin.rejected, ["水星の魔女"]);
    assert.equal(origin.summaryJa, "");
  }
});

/** 段階をつないで流し、Ollama へ送った内容を返す。 */
async function run(
  t: { mock: typeof import("node:test").mock },
  opts: { hint?: string; hits: EmojiSearchHit[]; wiki?: Record<string, EmojiSearchHit[]>; origin: object; long: object; short: object },
) {
  process.env.OLLAMA_BASE_URL = "http://ollama.invalid";
  process.env.OLLAMA_MODEL = "test-model";
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    const fields = Object.keys(body.format.properties);
    const content = fields.includes("phrase")
      ? { phrase: PHRASE, kana: "めいっぱいのしゅくふくをきみに" }
      : fields.includes("has_origin")
        ? opts.origin
        : fields.includes("ja_origin")
          ? opts.short
          : opts.long;
    return Response.json({ message: { content: JSON.stringify(content) } });
  });
  const queries: string[] = [];
  const result = explainEmoji(
    { name: ":blessing:", alt: PHRASE, searchText: "", hint: opts.hint },
    { search: { web: async (query) => (queries.push(query), opts.hits), wikipedia: async (query) => opts.wiki?.[query] ?? [] }, maxWebSearches: 2 },
  );
  return { result, bodies, queries };
}

const BLESSING_HITS = [
  { title: "機動戦士ガンダム 水星の魔女 - Wikipedia", url: "https://ja.wikipedia.org/wiki/g", snippet: `最終話の題名は「${ALIAS}」。` },
];
const BLESSING_ORIGIN = {
  has_origin: true, origin_ja: `『機動戦士ガンダム 水星の魔女』の最終話の題名「${ALIAS}」。`, origin_en: "",
  kind_ja: "アニメの最終話の題名", kind_en: "the title of an anime finale",
  works: [{ ja: "機動戦士ガンダム 水星の魔女" }], people: [], evidence: [1],
};
const NAMED = {
  long: {
    ja: "『機動戦士ガンダム 水星の魔女』の最終話の題名が元ネタだよ。だれかの門出や記念日を、心からお祝いしたいときに使ってね！",
    en: "This line comes from the title of an anime finale. Use it when you want to celebrate a new start or a special day with all your heart!",
  },
  short: {
    ja_origin: "『機動戦士ガンダム 水星の魔女』の最終話の題名だよ。", ja_detail: "心いっぱいのお祝いを贈る言葉だね。",
    ja_usage: "門出や記念日を祝うときに使ってね。",
    en_origin: "It comes from the title of an anime finale.", en_detail: "The phrase sends a heartfelt blessing.",
    en_usage: "Use it to celebrate a new start or a special day.",
  },
};

test(":blessing: の表記ゆれは、ヒントが無ければ作品名を書けず、ヒントで照合できれば書ける", async (t) => {
  // ヒントなし：根拠は「目一杯の…」と書いているので、言葉と結び付かない。
  const without = await run(t, { hits: BLESSING_HITS, origin: BLESSING_ORIGIN, ...NAMED });
  await assert.rejects(without.result, /unverified/);
  t.mock.restoreAll();

  const hinted = await run(t, { hint: HINT, hits: BLESSING_HITS, origin: { ...BLESSING_ORIGIN, hint_names: ["機動戦士ガンダム 水星の魔女", "YOASOBI", "祝福"] }, ...NAMED });
  const result = await hinted.result;
  assert.deepEqual(result.sources.origin.works.map((work) => work.ja), ["機動戦士ガンダム 水星の魔女"]);
  assert.deepEqual(result.sources.aliases, [ALIAS]);
  // 裏の取れない YOASOBI は、ヒントにあっても書かせない。
  assert.ok(result.sources.origin.rejected.includes("YOASOBI"));
  assert.equal(result.sources.webSearches, 2);
  const [phrase, origin, ...writing] = hinted.bodies.map((body) => body.messages.map((m: any) => m.content).join("\n"));
  // 言葉を決める段と書く段には、ヒントを渡さない。
  assert.doesNotMatch(phrase, /ヒント/);
  for (const body of writing) assert.doesNotMatch(body, /ヒント/);
  assert.match(origin, /運営\/報告者からのヒント（未検証。根拠で確かめられた場合だけ採用）: 機動戦士ガンダム/);
  assert.match(origin, new RegExp(`表記の別の書き方: ${ALIAS}`));
});

test("作品名は空白の後ろの部分でも裏を取る（機動戦士ガンダム 水星の魔女）", () => {
  // 根拠が副題「水星の魔女」だけで書いている場合。信頼できる辞典1件＋別の書き方で通る。
  const evidence = [
    item(1, "https://dic.pixiv.net/a/x", ALIAS, `水星の魔女の最終話の題名「${ALIAS}」。`),
  ];
  const origin = verifyOrigin(
    {
      ...DRAFT,
      summaryJa: `『機動戦士ガンダム 水星の魔女』の最終話の題名「${ALIAS}」。`,
      works: [{ ja: "機動戦士ガンダム 水星の魔女" }],
    },
    PHRASE,
    evidence,
    { aliases: [ALIAS] },
  );
  assert.deepEqual(origin.works.map((work) => work.ja), ["水星の魔女"]);
  // 正式名は、短い題名と結び付ける別の根拠が無いので書かせない（emojiTitle.test.ts）。
  assert.deepEqual(origin.rejected, ["機動戦士ガンダム 水星の魔女"]);
  assert.match(origin.summaryJa, /水星の魔女/);
  // 人物名は空白の後ろだけでは裏を取らない（姓だけの一致を認めない）。
  const person = verifyOrigin(
    { ...DRAFT, summaryJa: "水星の魔女の話。", works: [], people: [{ ja: "機動戦士ガンダム 水星の魔女" }] },
    PHRASE,
    evidence,
    { aliases: [ALIAS] },
  );
  assert.deepEqual(person.people, []);
});

test(":blessing: ヒント付きで、根拠が副題だけでも解説まで通る", async (t) => {
  const hits = [
    {
      title: ALIAS,
      url: "https://dic.pixiv.net/a/x",
      snippet: `水星の魔女の最終話の題名「${ALIAS}」。`,
    },
  ];
  const named = JSON.parse(
    JSON.stringify(NAMED).replaceAll("機動戦士ガンダム 水星の魔女", "水星の魔女"),
  );
  const hinted = await run(t, {
    hint: HINT,
    hits,
    origin: { ...BLESSING_ORIGIN, hint_names: ["機動戦士ガンダム 水星の魔女", "YOASOBI", "祝福"] },
    ...named,
  });
  const result = await hinted.result;
  assert.deepEqual(result.sources.origin.works.map((work) => work.ja), ["水星の魔女"]);
  assert.equal(result.sources.webSearches, 2);
  assert.match(result.long.ja, /『水星の魔女』/);
});

test("ヒントが誤っていれば、作品名を書いた解説は保存されず、一般論なら通る", async (t) => {
  const wrong = "進撃の巨人のセリフ";
  const hits = [{ title: "祝福の意味", url: "https://kotobank.jp/w", snippet: "祝福は、幸福を祈ること。" }];
  const origin = {
    has_origin: true, origin_ja: "進撃の巨人のセリフ", origin_en: "", kind_ja: "漫画のセリフ", kind_en: "",
    works: [], people: [], evidence: [], hint_names: ["進撃の巨人"],
  };
  const claimed = {
    long: { ja: "進撃の巨人のセリフだよ。だれかの門出や記念日を、心からお祝いしたいときに使ってね！", en: NAMED.long.en },
    short: NAMED.short,
  };
  const bad = await run(t, { hint: wrong, hits, origin, ...claimed });
  await assert.rejects(bad.result, /unverified name 進撃の巨人/);
  t.mock.restoreAll();

  const general = {
    long: { ja: "心いっぱいのお祝いを伝える言葉だよ。だれかの門出や記念日を、心からお祝いしたいときに使ってね！", en: "A warm phrase that sends your best wishes to someone. Use it when you want to celebrate a new start or a special day!" },
    short: { ...NAMED.short, ja_origin: "心いっぱいのお祝いを伝える言葉だよ。", en_origin: "It is a warm phrase that sends your best wishes." },
  };
  const ok = await run(t, { hint: wrong, hits, origin, ...general });
  const result = await ok.result;
  assert.deepEqual(result.sources.origin.works, []);
  assert.equal(result.sources.webSearches, 2);
});

test("最初の根拠に作品名が無くても、ヒントの作品名を候補として調べ、記事で裏が取れたときだけ書く", async (t) => {
  // 曲の記事だけが見つかり、モデルは作品名を挙げられなかった（2026-12-21 の試行）。
  const hits = [{ title: "祝福", url: "https://ja.wikipedia.org/wiki/s", snippet: `末尾のフレーズ「${ALIAS}」` }];
  const formal = "機動戦士ガンダム 水星の魔女";
  const origin = { ...BLESSING_ORIGIN, origin_ja: "曲の末尾のフレーズ", works: [], hint_names: [formal], hint_works: [formal, "ヒントに無い作品"] };
  const wiki = {
    [`${ALIAS} 水星の魔女`]: [{ title: formal, url: "https://ja.wikipedia.org/wiki/g", snippet: `最終回「${ALIAS}」『${formal}』公式サイト` }],
  };
  const found = await (await run(t, { hint: HINT, hits, wiki, origin, ...NAMED })).result;
  assert.deepEqual(found.sources.origin.works.map((work) => work.ja), [formal]);
  assert.equal(found.sources.webSearches, 2);
  t.mock.restoreAll();
  // 記事が見つからなければ、ヒントに書いてあっても書けない。
  const missing = await run(t, { hint: HINT, hits, origin, ...NAMED });
  await assert.rejects(missing.result, /unverified name 機動戦士ガンダム 水星の魔女/);
});

test("「言葉」の欄は表記ゆれとして照合に使えるが、作品名や無関係な語は別の書き方にしない", () => {
  const hint = composeExplanationHint({ words: ALIAS, origin: "水星の魔女" });
  assert.deepEqual(aliases(hint), [ALIAS]);
  assert.deepEqual(splitExplanationHint(hint), { words: ALIAS, origin: "水星の魔女" });
  // 空白や読点を含む言葉・囲みを付けて書いた言葉も、ひとまとまりのまま渡る。
  const spaced = composeExplanationHint({ words: "『目一杯の 祝福を、君に』", origin: "" });
  assert.equal(aliases(spaced)[0], "目一杯の 祝福を、君に");
  assert.deepEqual(aliases(composeExplanationHint({ words: "機動戦士ガンダム" })), []);
  assert.equal(composeExplanationHint({ words: " ", origin: " " }), "");
  assert.deepEqual(splitExplanationHint("水星の魔女"), { words: "", origin: "水星の魔女" });
});

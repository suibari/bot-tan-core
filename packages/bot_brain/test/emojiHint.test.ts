import assert from "node:assert/strict";
import { test } from "node:test";
import {
  explainEmoji,
  gatherEmojiEvidence,
  normalizeForMatch,
  verifyName,
  verifyOrigin,
  type EmojiEvidence,
  type EmojiSearchHit,
} from "../src/ai/explainEmoji.js";
import { deniesOrigin, hintAliases, hintQueryTerms, namesInHint, titlesInHint } from "../src/ai/emojiHint.js";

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

test("運営の記入からは、そのまま書かれている名前だけを採り、ふつうの語と否定された名前は採らない", () => {
  const names = (hint: string, named: string[]) => namesInHint(hint, named, normalizeForMatch);
  assert.deepEqual(names("アニメの名言。銀魂のセリフ", ["銀魂", "ヒントに無い名前", "アニメ"]), ["銀魂"]);
  assert.deepEqual(names("遊戯王ではなくジョジョの奇妙な冒険", ["遊戯王", "ジョジョの奇妙な冒険"]), ["ジョジョの奇妙な冒険"]);
  assert.deepEqual(titlesInHint("『鋼の絆物語』の決めゼリフ。『遊戯王』ではない"), ["鋼の絆物語"]);
  for (const none of ["元ネタなし", "特になし。", "元ネタはありません", "なし"]) assert.equal(deniesOrigin(none), true, none);
  for (const some of ["名無しの権兵衛", "『なし』という曲", HINT]) assert.equal(deniesOrigin(some), false, some);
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

test("別の書き方でも、名前が同じページに無ければ裏が取れたことにしない", () => {
  const blog = item(1, "https://blog.example/1", "水星の魔女 感想", `最終話「${ALIAS}」を見た`);
  const wiki = item(3, "https://ja.wikipedia.org/wiki/x", "機動戦士ガンダム 水星の魔女", `第24話「${ALIAS}」`);
  assert.equal(verifyName("水星の魔女", PHRASE, [wiki]), undefined);
  assert.deepEqual(verifyName("水星の魔女", PHRASE, [wiki], [ALIAS]), [3]);
  assert.deepEqual(verifyName("水星の魔女", PHRASE, [blog], [ALIAS]), [1]);
  // 言葉の一部と同じ名前（祝福）は、言葉の外にも書かれていなければ裏が取れたことにしない。
  assert.equal(verifyName("祝福", PHRASE, [wiki], [ALIAS]), undefined);
});

const DRAFT = {
  hasOrigin: true, summaryEn: "", kindJa: "アニメの最終話の題名", kindEn: "", people: [],
};

/** 段階をつないで流し、Ollama へ送った内容を返す。 */
async function run(
  t: { mock: typeof import("node:test").mock },
  opts: { hint?: string; hits: EmojiSearchHit[]; wiki?: Record<string, EmojiSearchHit[]>; origin: object; parts?: object },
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
        : (opts.parts ?? PARTS);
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
/** 部品には、裏の取れていないかもしれない作品名をわざと書かせる。 */
const MEANING = { characters: [], meaning_ja: "たくさん祝う気持ちの言葉だよ。", meaning_en: "It means many blessings to you." };
const PARTS = {
  ...MEANING,
  usage_ja: "機動戦士ガンダム 水星の魔女が好きなときに使ってね。門出や記念日を祝いたいときに使ってね。",
  usage_en: "Use it to celebrate a new start or a special day.",
  comment_ja: "", comment_en: "",
};
const GENERAL = `${MEANING.meaning_ja}門出や記念日を祝いたいときに使ってね。`;

test(":blessing: の表記ゆれは、ヒントが無ければ作品名を書けず、ヒントで照合できれば書ける", async (t) => {
  // ヒントなし：根拠は「目一杯の…」と書いているので、言葉と結び付かない。
  const without = await run(t, { hits: BLESSING_HITS, origin: BLESSING_ORIGIN });
  const general = await without.result;
  assert.equal(general.short.ja, GENERAL);
  assert.deepEqual(general.sources.droppedParts, ["usage_ja:unverified-name"]);
  t.mock.restoreAll();

  const hinted = await run(t, {
    hint: HINT, hits: BLESSING_HITS,
    origin: { ...BLESSING_ORIGIN, hint_works: ["機動戦士ガンダム 水星の魔女"], hint_people: [], hint_en: "It comes from the finale." },
  });
  const result = await hinted.result;
  assert.deepEqual(result.sources.origin.works.map((work) => work.ja), ["機動戦士ガンダム 水星の魔女"]);
  assert.match(result.short.ja, /『機動戦士ガンダム 水星の魔女』のエピソードのタイトルだよ。$/);
  assert.deepEqual(result.sources.aliases, [ALIAS]);
  assert.equal(result.sources.webSearches, 2);
  const [phrase, origin, writing] = hinted.bodies.map((body) => body.messages.map((m: any) => m.content).join("\n"));
  // 言葉を決める段には渡さない（言葉が作品名に置き換わる）。
  assert.doesNotMatch(phrase, /水星の魔女/);
  assert.match(origin, /運営が書いた元ネタ: 機動戦士ガンダム/);
  assert.match(origin, new RegExp(`表記の別の書き方: ${ALIAS}`));
  assert.match(writing, /元ネタ（運営が確かめた事実/);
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
  const hinted = await run(t, {
    hint: HINT,
    hits,
    origin: { ...BLESSING_ORIGIN, hint_works: ["機動戦士ガンダム 水星の魔女"], hint_people: [], hint_en: "" },
  });
  const result = await hinted.result;
  // 根拠は短い題名だけでも、運営の書いた題名のまま書く。
  assert.deepEqual(result.sources.origin.works.map((work) => work.ja), ["機動戦士ガンダム 水星の魔女"]);
  assert.equal(result.sources.webSearches, 2);
  assert.match(result.long.ja, /『機動戦士ガンダム 水星の魔女』/);
});

/** 運営の記入だけがあり、検索では何も見つからないとき。 */
const FOUND_NOTHING = {
  has_origin: false, origin_ja: "", origin_en: "", kind_ja: "", kind_en: "", works: [], people: [], evidence: [],
  hint_works: [], hint_people: [], hint_en: "",
};

test("運営が書いた元ネタは、検索で裏が取れなくても本文に入る", async (t) => {
  const origin = { ...FOUND_NOTHING, works: [{ ja: "検索で拾った別作品" }], hint_works: ["鋼の絆物語", "記入に無い作品"], hint_people: ["ナギ"] };
  const { result } = await run(t, { hint: "鋼の絆物語のナギの決めゼリフ", hits: [], origin });
  const { short, long, sources } = await result;
  for (const text of [short.ja, long.ja]) assert.match(text, /『鋼の絆物語』のナギの決めゼリフだよ。/);
  for (const text of [short.en, long.en]) assert.match(text, /It's a signature line from "鋼の絆物語"\./);
  assert.doesNotMatch(JSON.stringify([short, long]), /別作品|記入に無い/);
  assert.equal(sources.webSearches, 2);
});

test("運営の元ネタから名前を取り出せなければ、書かれた文をそのまま入れる", async (t) => {
  const { result } = await run(t, {
    hint: "昔の手書き掲示板で流行ったあいさつ", hits: [],
    origin: { ...FOUND_NOTHING, hint_en: "It comes from a greeting on old hand-drawn boards." },
  });
  const { short } = await result;
  assert.match(short.ja, /元ネタは、昔の手書き掲示板で流行ったあいさつだよ。/);
  assert.match(short.en, /It comes from a greeting on old hand-drawn boards\./);
});

test("運営が「元ネタなし」と書けば、検索も特定もせず、元ネタを書かない", async (t) => {
  const { result, bodies, queries } = await run(t, { hint: "元ネタなし", hits: BLESSING_HITS, origin: BLESSING_ORIGIN, parts: { ...PARTS, usage_ja: "祝いたいときに使ってね。" } });
  assert.equal((await result).short.ja, `${MEANING.meaning_ja}祝いたいときに使ってね。`);
  assert.deepEqual(queries, []);
  assert.equal(bodies.length, 2);
});

test("運営が書いた元ネタでも、安全判定は通す", async (t) => {
  const { result } = await run(t, { hint: "下ネタのセリフ", hits: [], origin: FOUND_NOTHING });
  assert.ok((await result).findings.length > 0);
});

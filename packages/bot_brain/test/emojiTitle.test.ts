import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildShortExplainMessages,
  EmojiSearchQuotaError,
  mentionsPhrase,
  originProblem,
  researchTitles,
  resolveWorkTitle,
  verifyOrigin,
  withEnglishTitles,
  type EmojiEvidence,
  type EmojiOriginSearch,
  type EmojiSearchHit,
} from "../src/ai/explainEmoji.js";
import { expandTitle, relatedTitles, statedAbbreviations } from "../src/ai/emojiTitle.js";

const PHRASE = "めいっぱいの祝福をきみに";
const ALIAS = "目一杯の祝福を君に";
const SHORT = "水星の魔女";
const FORMAL = "機動戦士ガンダム 水星の魔女";

const item = (id: number, url: string, title: string, snippet: string): EmojiEvidence => ({
  id, title, url, domain: new URL(url).hostname, snippet, kind: "web", query: "q",
});
/** 第1段階：言葉と「水星の魔女」だけを書いた辞典。 */
const SAID = item(1, "https://dic.pixiv.net/a/x", ALIAS, `水星の魔女の最終話の題名「${ALIAS}」。`);
/** 第2段階：正式名の記事。言葉には触れない。 */
const ARTICLE = item(2, "https://ja.wikipedia.org/wiki/g", FORMAL, `『${FORMAL}』は、サンライズ制作による日本のテレビアニメ。`);

const DRAFT = {
  hasOrigin: true,
  summaryJa: `『${FORMAL}』の最終話の題名「${ALIAS}」。`,
  summaryEn: "",
  kindJa: "アニメの最終話の題名",
  kindEn: "",
  works: [{ ja: FORMAL, en: "Mobile Suit Gundam: The Witch from Mercury" }],
  people: [],
};
const verify = (evidence: EmojiEvidence[], works = DRAFT.works, hintNames: string[] = []) =>
  verifyOrigin({ ...DRAFT, works }, PHRASE, evidence, { aliases: [ALIAS], hintNames });
const said = (title: string) => ({ ja: `元ネタは『${title}』の最終話の題名だよ。`, en: "It is a finale title." });

test(":blessing: 言葉→短い題名、短い題名→正式名が別々の根拠で通れば、正式名を書ける", () => {
  // モデルが正式名を挙げても、短い題名しか挙げなくても同じ。
  for (const works of [DRAFT.works, [{ ja: SHORT }]] as { ja: string; en: string }[][]) {
    const origin = verify([SAID, ARTICLE], works);
    assert.deepEqual(origin.works.map((work) => work.ja), [FORMAL]);
    // 2段階それぞれの根拠を、後から追えるように残す。
    assert.deepEqual(origin.works[0].verification, {
      route: "two-stage", short: SHORT, phraseEvidence: [1], formalEvidence: [2],
    });
    assert.equal(originProblem(said(FORMAL), origin), undefined);
  }
});

test("第2段階の根拠が無ければ、正式名は禁止リストに入り、短い題名だけを書ける", () => {
  const origin = verify([SAID]);
  assert.deepEqual(origin.works.map((work) => work.ja), [SHORT]);
  assert.deepEqual(origin.works[0].verification, {
    route: "short-only", short: SHORT, phraseEvidence: [1], formalEvidence: [], unconfirmed: [FORMAL],
  });
  assert.ok(origin.rejected.includes(FORMAL));
  // 正式名の英語も書かせない。
  assert.equal(origin.works[0].en, undefined);
  assert.ok(origin.rejected.includes("Mobile Suit Gundam: The Witch from Mercury"));
  // 説明は短い題名に言い換えて残す。
  assert.equal(origin.summaryJa, `『${SHORT}』の最終話の題名「${ALIAS}」。`);
  assert.equal(originProblem(said(SHORT), origin), undefined);
  assert.match(originProblem(said(FORMAL), origin) ?? "", /unverified name 機動戦士ガンダム 水星の魔女/);
  assert.match(
    originProblem({ ...said(SHORT), ja: `${FORMAL}の最終話の題名だよ。` }, origin) ?? "",
    /unverified name/,
  );
});

test("第2段階も、信頼できる辞典1件か別々のサイト2件が要る。第1段階の根拠は数えない", () => {
  const blog = item(2, "https://blog.example/1", "感想", `『${FORMAL}』を見た`);
  const sameSite = item(3, "https://www.blog.example/2", "感想2", `『${FORMAL}』の続き`);
  const other = item(4, "https://other.example.net/1", "考察", `『${FORMAL}』の考察`);
  assert.equal(verify([SAID, blog]).works[0].ja, SHORT);
  assert.equal(verify([SAID, blog, sameSite]).works[0].ja, SHORT);
  // 裏付けの足りない正式名が根拠にあっても、書いてはいけない。
  assert.match(originProblem(said(FORMAL), verify([SAID, blog], [{ ja: SHORT, en: "" }])) ?? "", /unverified/);
  assert.equal(verify([SAID, blog, other]).works[0].ja, FORMAL);
  // 第1段階の片方だけに正式名があっても、別の根拠にはならない。
  const a = item(1, "https://a.example/1", "最終回", `『${FORMAL}』の「${ALIAS}」`);
  const b = item(2, "https://b.example.net/1", "最終回", `水星の魔女の「${ALIAS}」`);
  assert.equal(verify([a, b]).works[0].ja, SHORT);
});

test("ヒントに正式名があっても、根拠が無ければ書けない", () => {
  // 短い題名までの裏は取れているとき。
  const partial = verify([SAID], [{ ja: SHORT, en: "" }], [FORMAL]);
  assert.deepEqual(partial.works.map((work) => work.ja), [SHORT]);
  assert.ok(partial.rejected.includes(FORMAL));
  // 第1段階も通らないとき。正式名の記事があるだけでは、作品名に触れない。
  const none = verify([ARTICLE], DRAFT.works, [FORMAL, SHORT]);
  assert.deepEqual(none.works, []);
  assert.ok(none.rejected.includes(FORMAL) && none.rejected.includes(SHORT));
  assert.match(originProblem(said(SHORT), none) ?? "", /unverified/);
});

test("無関係な正式名へは広げない", () => {
  const wiki = (id: number, title: string, snippet: string) =>
    item(id, `https://ja.wikipedia.org/wiki/${id}`, title, snippet);
  // 短い題名を後ろに持たない題名、続編・派生作品。
  for (const title of ["機動戦士ガンダム 閃光のハサウェイ", `${FORMAL} Season2`, `${SHORT}展`, `ガンダム${SHORT}たち`]) {
    const origin = verify([SAID, wiki(2, title, `『${title}』は、作品である。`)], [{ ja: SHORT, en: "" }], [title]);
    assert.deepEqual(origin.works.map((work) => work.ja), [SHORT], title);
    assert.match(originProblem(said(title), origin) ?? "", /unverified/, title);
  }
  // 同じ副題の別の題名も裏付けられたら、選べないので広げない。
  const rival = "別のシリーズ 水星の魔女";
  const both = verify([SAID, ARTICLE, wiki(3, rival, `『${rival}』は小説。`)]);
  assert.deepEqual(both.works.map((work) => work.ja), [SHORT]);
  assert.ok(both.rejected.includes(FORMAL) && both.rejected.includes(rival));
  // 短い題名の記事があれば、それが正式名。
  assert.equal(expandTitle(SHORT, [1], [SAID, ARTICLE, wiki(3, SHORT, "小説。")]), undefined);
  // 短い語は、別の作品の副題にも付く。
  assert.deepEqual(relatedTitles("祝福", [wiki(2, "物語の終わりに 祝福", "曲。")]), []);
  // シリーズ名ではない語が付いただけの題名は、正式名ではない。
  assert.deepEqual(relatedTitles(SHORT, [wiki(2, "x", `『劇場版 ${SHORT}』と『TVアニメ ${SHORT}』`)]), []);
});

test("副題と前の部分の両方が言葉と結び付くときは、副題を採る（別作品の『機動戦士ガンダム』に縮めない）", () => {
  const origin = verify([
    item(1, "https://ja.wikipedia.org/wiki/s", "祝福 (YOASOBIの曲)", `機動戦士ガンダム #水星の魔女 最終話「${ALIAS}」エンディングテーマ`),
  ]);
  assert.deepEqual(origin.works.map((work) => work.ja), [SHORT]);
});

test("略称は、根拠が正式名の略称だと書いているときだけ正式名へ広げる", () => {
  const phrase = "僕と契約して、魔法少女になってよ";
  const line = item(1, "https://dic.nicovideo.jp/a/x", phrase, `まどマギのキュゥべえの台詞「${phrase}」`);
  const full = "魔法少女まどか☆マギカ";
  const stated = item(2, "https://ja.wikipedia.org/wiki/m", full, `『${full}』は、日本のテレビアニメ。略称は「まどマギ」。`);
  const silent = item(2, "https://ja.wikipedia.org/wiki/m", full, `『${full}』は、日本のテレビアニメ。`);
  const resolve = (name: string, evidence: EmojiEvidence[]) => resolveWorkTitle(name, phrase, evidence);
  assert.equal(resolve("まどマギ", [line, stated])?.ja, full);
  assert.equal(resolve("まどマギ", [line, silent])?.ja, "まどマギ");
  // モデルが正式名を挙げ、言葉の根拠には略称だけがあるとき。
  assert.deepEqual(statedAbbreviations(full, [stated]), ["まどマギ"]);
  assert.deepEqual(resolve(full, [line, stated])?.verification, {
    route: "two-stage", short: "まどマギ", phraseEvidence: [1], formalEvidence: [2],
  });
  assert.equal(resolve(full, [line, silent]), undefined);
  // 長い略称の一部としてだけ書かれているときは、略称と書いたことにしない。
  const longer = item(2, "https://ja.wikipedia.org/wiki/m", full, `『${full}』。略称は「まどマギポータブル」。`);
  assert.equal(resolve("まどマギ", [line, longer])?.ja, "まどマギ");
  // 同じ記事に別の作品の略称が書かれていても、その略称にはしない。
  const other = item(2, "https://blog.example/m", "雑記", `『${full}』と『この素晴らしい世界に祝福を！』（略称「まどマギ」）`);
  assert.deepEqual(statedAbbreviations(full, [other]), []);
});

/** 検索を数える口。wikipedia は検索語ごと、web は順に返す。 */
function fakeSearch(wiki: Record<string, EmojiSearchHit[]>, web: () => EmojiSearchHit[] = () => []) {
  const asked: string[] = [];
  const search: EmojiOriginSearch = {
    web: async (query) => (asked.push(`web:${query}`), web()),
    wikipedia: async (query) => (asked.push(`wiki:${query}`), wiki[query] ?? []),
  };
  return { search, asked };
}
const hit = ({ title, url, snippet }: EmojiEvidence): EmojiSearchHit => ({ title, url, snippet });
const gathered = (evidence: EmojiEvidence[], webSearches = 1) => ({ evidence, queries: ["q"], webSearches });
const research = (evidence: EmojiEvidence[], search: EmojiOriginSearch, max = 2, webSearches = 1, works = [{ ja: FORMAL }]) =>
  researchTitles(works, PHRASE, gathered(evidence, webSearches), search, { aliases: [ALIAS], maxWebSearches: max });

test("すでにある根拠で両段階が通れば、追加の検索をしない", async () => {
  const { search, asked } = fakeSearch({});
  const result = await research([SAID, ARTICLE], search);
  assert.deepEqual(asked, []);
  assert.equal(result.webSearches, 1);
});

test("第2段階が足りなければ Wikipedia で短い題名を引き、関係する記事だけを根拠に足す", async () => {
  const unrelated = item(9, "https://ja.wikipedia.org/wiki/z", "閃光のハサウェイ", "『機動戦士ガンダム 閃光のハサウェイ』");
  const { search, asked } = fakeSearch({ [SHORT]: [hit(unrelated), hit(ARTICLE)] });
  const result = await research([SAID], search);
  assert.deepEqual(asked, [`wiki:${SHORT}`]);
  assert.equal(result.webSearches, 1);
  assert.deepEqual(result.queries, ["q", `wikipedia:${SHORT}`]);
  assert.deepEqual(result.evidence.map((e) => [e.id, e.title]), [[1, ALIAS], [2, FORMAL]]);
  assert.equal(verify(result.evidence).works[0].ja, FORMAL);
});

test("Wikipedia で足りないときだけ、残っている回数の中で Web 検索を1回使う", async () => {
  const sites = [
    { title: "考察", url: "https://a.example/1", snippet: `『${FORMAL}』の考察` },
    { title: "感想", url: "https://b.example.net/1", snippet: `『${FORMAL}』の感想` },
  ];
  const left = fakeSearch({}, () => sites);
  const result = await research([SAID], left.search);
  assert.deepEqual(left.asked, [`wiki:${SHORT}`, `web:${FORMAL}`]);
  assert.equal(result.webSearches, 2);
  assert.equal(verify(result.evidence).works[0].ja, FORMAL);
  // 使い切っていれば引かず、短い題名に留める。
  const spent = fakeSearch({}, () => sites);
  const stopped = await research([SAID], spent.search, 2, 2);
  assert.deepEqual(spent.asked, [`wiki:${SHORT}`]);
  assert.equal(stopped.webSearches, 2);
  assert.equal(verify(stopped.evidence).works[0].ja, SHORT);
  // 枠切れは最初の検索と同じく上へ返す（ワーカーがその日を止める）。
  const quota = fakeSearch({}, () => {
    throw new EmojiSearchQuotaError("quota");
  });
  await assert.rejects(research([SAID], quota.search), EmojiSearchQuotaError);
});

test("第1段階を補う検索は、その作品自身の記事に言葉がそのまま書かれているときだけ根拠にする", async () => {
  const query = `${ALIAS} ${SHORT}`;
  const own = { ...hit(ARTICLE), snippet: `最終回「${ALIAS}」『${FORMAL}』公式サイト` };
  const good = await research([], fakeSearch({ [query]: [own] }).search);
  assert.deepEqual(verify(good.evidence).works.map((work) => [work.ja, work.verification?.route]), [[FORMAL, "direct"]]);
  // 誤ったヒントの題名で引いて、言葉と題名が別の記事（声優など）に並んだだけのもの。
  const wrong = "進撃の巨人";
  const cast = { title: "ある声優", url: "https://ja.wikipedia.org/wiki/v", snippet: `進撃の巨人、水星の魔女「${ALIAS}」` };
  const mixed = await research([], fakeSearch({ [`${ALIAS} ${wrong}`]: [cast] }).search, 2, 1, [{ ja: wrong }]);
  assert.deepEqual(mixed.evidence, []);
  assert.deepEqual(verify(mixed.evidence, [{ ja: wrong, en: "" }]).works, []);
});

test("英語の正式名は途中で切らず、その一部を禁止リストに残さない", async () => {
  const fill = (ja: string, title: string, snippet: string, rejected: string[]) =>
    withEnglishTitles(
      { ...DRAFT, works: [{ ja, evidence: [1] }], people: [], rejected },
      { web: async () => [], wikipedia: async () => [{ title, url: "u", snippet }] },
    );
  const en = "Mobile Suit Gundam: The Witch from Mercury";
  const witch = await fill(FORMAL, en, `${en} (Japanese: ${FORMAL}, Hepburn: Kidō Senshi Gandamu)`, [en]);
  assert.equal(witch.works[0].en, en);
  assert.deepEqual(witch.rejected, []);
  // 題名の途中の語が切り出しの対象外でも、記事の題名で補う。
  const under = await fill("月の下", "Life Under Moon", "Life under Moon (Japanese: 月の下)", []);
  assert.equal(under.works[0].en, "Life Under Moon");
  const slayer = await fill("鬼滅の刃", "Demon Slayer: Kimetsu no Yaiba", "Demon Slayer: Kimetsu no Yaiba (Japanese: 鬼滅の刃)", ["Kimetsu no Yaiba", "Rengoku"]);
  assert.deepEqual(slayer.rejected, ["Rengoku"]);
  // 短い題名しか書けないときは、正式名の英語も採らない。
  assert.equal((await fill(SHORT, en, `${en} (Japanese: ${FORMAL}, Hepburn: x)`, [en])).works[0].en, undefined);
});

test("正式名が長いときは、短い版のほかの欄を縮める目安を渡す（上限は変えない）", () => {
  const long = { ja: "あ", en: "a" };
  const user = (works: { ja: string; en?: string }[]) =>
    buildShortExplainMessages(long, { ...verify([SAID, ARTICLE]), works: works.map((w) => ({ ...w, evidence: [1] })) })[1].content;
  const named = user([{ ja: FORMAL, en: "Mobile Suit Gundam: The Witch from Mercury" }]);
  assert.match(named, /ja_origin は「『機動戦士ガンダム 水星の魔女』の〜だよ。」だけ/);
  assert.match(named, /en_detail and en_usage under 61 characters each/);
  assert.doesNotMatch(user([{ ja: "遊戯王", en: "Yu-Gi-Oh!" }]), /作品名が長い|title is long/);
});

test("言葉の照合は、離れた所にある断片を合わせて一致にしない（スターバースト・ストリーム → ベイブレードバースト）", () => {
  const phrase = "スターバースト・ストリーム";
  // 2026-12-21 の試行で Wikipedia が返した抜粋を短くしたもの。
  const beyblade = item(
    1, "https://ja.wikipedia.org/wiki/b", "ベイブレードバースト",
    "『ベイブレードバースト』のバーストギミックを継承している。Xではスタジアムの外周部に「エクストリームライン」と呼ばれる歯車状帯が設置されている。",
  );
  assert.equal(mentionsPhrase(`${beyblade.title} ${beyblade.snippet}`, phrase), false);
  assert.equal(resolveWorkTitle("ベイブレードバースト", phrase, [beyblade]), undefined);
  assert.equal(mentionsPhrase("二刀流の上位剣技「スターバーストストリーム」を放つ", phrase), true);
  assert.equal(mentionsPhrase("ジョジョの「スゴ味」があるッ！という台詞", "スゴ味があるッ！"), true);
});

test("運営がヒントで示して裏の取れた作品名は、別の裏の取れた題名だけで済ませられない", () => {
  const origin = verify([SAID, ARTICLE]);
  const works = [{ ...origin.works[0], requested: true as const }, { ja: "祝福", evidence: [1] }];
  const song = { ja: "元ネタは『祝福』の最後のフレーズだよ。", en: "It is a song." };
  assert.match(originProblem(song, { ...origin, works }) ?? "", /must name the origin work 『機動戦士ガンダム 水星の魔女』$/);
  assert.equal(originProblem(song, { ...origin, works: works.map(({ ja, evidence }) => ({ ja, evidence })) }), undefined);
});

test("別の長い題名の一部としてだけ書かれた名前は、裏が取れたことにしない（『機動戦士ガンダム』は別の作品）", () => {
  // 誤ったヒント「機動戦士ガンダム 閃光のハサウェイ」で、根拠は水星の魔女（2026-12-21 の試行）。
  const evidence = [
    item(1, "https://dic.pixiv.net/a/s", "祝福(YOASOBI)", `アニメ『${FORMAL}』のオープニングテーマ。最終話は「${ALIAS}」`),
    item(2, "https://news.example/1", "最終回", `『${FORMAL}』Season2の「${ALIAS}」が放送されました`),
  ];
  const wrong = "機動戦士ガンダム 閃光のハサウェイ";
  const origin = verify(evidence, [{ ja: wrong, en: "" }, { ja: FORMAL, en: "" }], [wrong]);
  assert.deepEqual(origin.works.map((work) => work.ja), [FORMAL]);
  assert.deepEqual(verify(evidence, [{ ja: "機動戦士ガンダム", en: "" }]).works, []);
  assert.ok(origin.rejected.includes(wrong));
  // その作品自身を書いた根拠があれば認める。
  const own = item(3, "https://dic.nicovideo.jp/a/g", "台詞", `「${ALIAS}」は『機動戦士ガンダム』の台詞。『${FORMAL}』ではない。`);
  assert.deepEqual(verify([own], [{ ja: "機動戦士ガンダム", en: "" }]).works.map((work) => work.ja), ["機動戦士ガンダム"]);
});

test("略称と正式名の両方が挙がったら、裏の取れた正式名にまとめる（曖昧さ回避のページに惑わされない）", () => {
  const phrase = "スターバースト・ストリーム";
  const formal = "ソードアート・オンライン";
  const evidence = [
    item(1, "https://dic.pixiv.net/a/x", phrase, `『${formal}』のユニークスキル。SAOで登場した技の中で2番目に手数が多い。`),
    item(2, "https://ja.wikipedia.org/wiki/SAO", "SAO", `SAO サンパウロのIATA都市コード ${formal} (Sword Art Online) の略。`),
    item(3, "https://ja.wikipedia.org/wiki/x", formal, `『${formal}』（Sword Art Online）は、川原礫によるライトノベル。略称は「SAO」。`),
  ];
  const origin = verifyOrigin(
    { ...DRAFT, summaryJa: "", works: [{ ja: "SAO", requested: true }, { ja: formal }] }, phrase, evidence,
  );
  assert.deepEqual(origin.works.map((work) => [work.ja, work.requested]), [[formal, true]]);
  assert.ok(!origin.rejected.includes(formal));
});

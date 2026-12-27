import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUZZWORD_CHUNK_POSTS,
  BUZZWORD_MAX_POSTS,
  BUZZWORD_POST_MAX_CHARS,
  buzzwordExcerpt,
  chunkBuzzwordPosts,
  collectBuzzwordCandidates,
  containsNegativeWord,
  isGenericExpression,
  isNegativeTerm,
  isUnfitBuzzword,
  mentionsSelf,
  selectBuzzwordPosts,
  verifiedBuzzwordFinds,
  type BuzzwordPost,
  type WrappedPostInput,
  type WrappedWeek,
} from "../src/index.js";

const post = (text: string, valence: number | null, iso: string): WrappedPostInput => ({
  text,
  valence,
  createdAt: new Date(iso),
});

const base = { timeZone: "Asia/Tokyo", japanese: true, weeks: [] as WrappedWeek[] };
const day = (i: number) => `2026-06-${String((i % 28) + 1).padStart(2, "0")}T12:00:00+09:00`;
const positives = (n: number, text = (i: number) => `楽しい日${i}`) =>
  Array.from({ length: n }, (_, i) => post(text(i), 2, day(i)));

test("気分がプラスの投稿を、古い順に、本人のタイムゾーンでの月を付けて材料にする（SEASON-25）", () => {
  const posts = [
    post("二番目", 2, "2026-03-01T00:30:00+09:00"),
    post("一番目", 3, "2026-01-31T23:30:00+09:00"),
    post("マイナス", -2, "2026-02-01T12:00:00+09:00"),
    ...positives(4),
  ];
  const input = selectBuzzwordPosts({ ...base, posts });
  assert.equal(input.japanese, true);
  assert.deepEqual(input.posts.slice(0, 2), [
    { text: "一番目", month: 1 },
    { text: "二番目", month: 3 },
  ]);
  assert.equal(input.posts.some((p) => p.text === "マイナス"), false);
});

test("ポジティブな投稿が少なすぎれば材料を空にする", () => {
  const input = selectBuzzwordPosts({ ...base, posts: positives(4) });
  assert.deepEqual(input.posts, []);
});

test("つらい週の投稿は、気分がプラスでも材料にしない", () => {
  const posts = [
    ...positives(5),
    post("つらい週の楽しい投稿", 3, "2026-06-10T12:00:00+09:00"),
  ];
  const weeks: WrappedWeek[] = [{ start: "2026-06-08", median: -2 }];
  const texts = selectBuzzwordPosts({ ...base, weeks, posts }).posts.map((p) => p.text);
  assert.equal(texts.includes("つらい週の楽しい投稿"), false);
});

test("ポジティブな投稿が少ない人は、気分の読めない・中立の投稿も材料にする", () => {
  const posts = [...positives(5), post("中立", 0, day(10)), post("読めない", null, day(11)), post("マイナス", -1, day(12))];
  const texts = selectBuzzwordPosts({ ...base, posts }).posts.map((p) => p.text);
  assert.equal(texts.includes("中立"), true);
  assert.equal(texts.includes("読めない"), true);
  assert.equal(texts.includes("マイナス"), false);

  const many = [...positives(160), post("中立", 0, day(10))];
  assert.equal(selectBuzzwordPosts({ ...base, posts: many }).posts.some((p) => p.text === "中立"), false);
});

test("材料の投稿からURL・メンション・カスタム絵文字の記法を外し、ハッシュタグは残す", () => {
  const posts = [post("カセットフーフー #月曜日撲滅委員会 https://example.com @someone.bsky.social :blob_cat:", 2, day(0)), ...positives(4)];
  assert.equal(selectBuzzwordPosts({ ...base, posts }).posts[0].text, "カセットフーフー #月曜日撲滅委員会");
});

test("材料の投稿は長さと件数に上限がある", () => {
  const long = selectBuzzwordPosts({ ...base, posts: positives(5, () => "あ".repeat(400)) });
  assert.equal([...long.posts[0].text].length, BUZZWORD_POST_MAX_CHARS);
  const many = selectBuzzwordPosts({
    ...base,
    posts: Array.from({ length: BUZZWORD_MAX_POSTS + 300 }, (_, i) => post(`投稿${i}`, 2, new Date(Date.UTC(2026, 0, 1) + i * 3600_000).toISOString())),
  });
  assert.equal(many.posts.length, BUZZWORD_MAX_POSTS);
  // 年間に散らすため、最初と最後の投稿を含む。
  assert.equal(many.posts[0].text, "投稿0");
  assert.equal(many.posts.at(-1)?.text, `投稿${BUZZWORD_MAX_POSTS + 299}`);
});

test("読ませるまとまりは月ごとに分け、多い月は同じくらいの件数に割る", () => {
  const posts: BuzzwordPost[] = [
    ...Array.from({ length: 3 }, (_, i) => ({ text: `三月${i}`, month: 3 })),
    ...Array.from({ length: BUZZWORD_CHUNK_POSTS + 10 }, (_, i) => ({ text: `一月${i}`, month: 1 })),
  ];
  const chunks = chunkBuzzwordPosts(posts);
  assert.deepEqual(
    chunks.map((c) => [c.month, c.posts.length]),
    [
      [1, 35],
      [1, 35],
      [3, 3],
    ],
  );
});

test("LLM が拾った言葉は、投稿に書かれているとおりに出てくるものだけ残す", () => {
  const posts: BuzzwordPost[] = [{ text: "今日もカセットフーフーした。Oomfie と遊んだ", month: 6 }];
  const found = verifiedBuzzwordFinds(
    [
      { expression: " カセットフーフー ", kind: "言い回し・フレーズ" },
      { expression: "oomfie", kind: "略し方・造語" },
      { expression: "カセットフーフー", kind: "口ぐせ・語尾" },
      { expression: "国民総ドーパミンドバドバ時代", kind: "言い回し・フレーズ" },
      { expression: "" },
      "壊れた形",
    ],
    posts,
  );
  assert.deepEqual(found, [
    { expression: "カセットフーフー", kind: "言い回し・フレーズ" },
    { expression: "oomfie", kind: "略し方・造語" },
  ]);
  assert.deepEqual(verifiedBuzzwordFinds("not array", posts), []);
});

test("拾った言葉をまとめ、出てくる投稿の数・月・抜粋を付けて多い順に並べる", () => {
  const posts: BuzzwordPost[] = [
    { text: "おはしゅけ！今日もいい天気", month: 1 },
    { text: "チンアナゴハットをかぶった", month: 2 },
    { text: "おはしゅけ〜", month: 5 },
    { text: "おはしゅけ。カップ焼きそば現象が起きた", month: 5 },
  ];
  const candidates = collectBuzzwordCandidates(
    [
      { expression: "チンアナゴハット", kind: "変な名前・呼び方" },
      { expression: "おはしゅけ", kind: "あいさつ" },
      { expression: "オハシュケ", kind: "口ぐせ・語尾" },
      { expression: "おはしゅけ", kind: "口ぐせ・語尾" },
    ],
    posts,
  );
  assert.deepEqual(
    candidates.map((c) => [c.term, c.posts, c.months, c.kinds]),
    [
      ["おはしゅけ", 3, [1, 5], ["あいさつ", "口ぐせ・語尾"]],
      ["オハシュケ", 0, [], ["口ぐせ・語尾"]],
      ["チンアナゴハット", 1, [2], ["変な名前・呼び方"]],
    ].filter(([, n]) => n),
  );
  assert.equal(candidates[0].excerpts.length, 3);
});

test("ハッシュタグは、まとめるときもタグの形のまま残す", () => {
  const posts: BuzzwordPost[] = [{ text: "今日の工作 #Nagi工作部", month: 4 }];
  const [candidate] = collectBuzzwordCandidates([{ expression: "#Nagi工作部", kind: "ハッシュタグ" }], posts);
  assert.equal(candidate.term, "#Nagi工作部");
  assert.match(candidate.excerpts[0], /#Nagi工作部/);
});

test("選考に回せない言葉を外す：長すぎる・自分の名前・汎用・ネガティブ・数字だけ", () => {
  for (const term of ["あ", "国民総ドーパミンドバドバ時代のはじまり", "botたんかわいい", "Nagi", "#Nagi開発部", "好きすぎる", "so good", "疲れた", "2026", "https://x", "ノミどもの", "デッキを"])
    assert.equal(isUnfitBuzzword(term), true, term);
  for (const term of ["カセットフーフー", "頑張るどん", "(^o^)", "#Nagiラーメン部", "oomfie", "MX4D", "おめめきらきらや", "ヤオヨロー！"])
    assert.equal(isUnfitBuzzword(term), false, term);
});

test("否定的な言葉を判定する", () => {
  assert.equal(isNegativeTerm("疲れた"), true);
  assert.equal(isNegativeTerm("しんどい"), true);
  assert.equal(isNegativeTerm("tired"), true);
  assert.equal(isNegativeTerm("カレー"), false);
  assert.equal(isNegativeTerm("ご機嫌"), false);
  assert.equal(containsNegativeWord("今日はご機嫌だね"), false);
  assert.equal(containsNegativeWord("I was so tired"), true);
});

test("抜粋は言葉の前後を切り出し、URLとメンションを除く", () => {
  const long = `${"あ".repeat(80)}カレーを作った${"い".repeat(80)} https://example.com @someone.bsky.social`;
  const excerpt = buzzwordExcerpt(long, "カレー");
  assert.match(excerpt, /^…あ+カレーを作ったい+…$/);
  assert.equal(excerpt.includes("example.com"), false);
  assert.equal(buzzwordExcerpt("Coffee time", "coffee"), "Coffee time");
  assert.match(buzzwordExcerpt("今日の工作 #Nagi工作部 https://example.com", "#nagi工作部"), /#Nagi工作部/);
});

test("Nagi と botたん自身の名前を含む言葉を判定する。部活のハッシュタグは含めない", () => {
  assert.equal(mentionsSelf("botたんのお部屋"), true);
  assert.equal(mentionsSelf("#botたん"), true);
  assert.equal(mentionsSelf("#nagi開発部"), true);
  assert.equal(mentionsSelf("#nagiラーメン部"), false);
  assert.equal(mentionsSelf("チンアナゴハット"), false);
});

test("汎用語と強調・決まり文句だけの言い回しを判定する", () => {
  for (const term of ["好きすぎる", "ほんとすき", "とてもいい", "すぎて草", "みたいな感じ", "かもだけど", "おもしろい", "してやる", "みなさんよろしくお願い"])
    assert.equal(isGenericExpression(term), true, term);
  for (const term of ["超かぐ", "ぬか床", "プリン会議", "チンアナゴハット", "(*´ω`*)", "頑張るどん", "がんばるぞい", "おめあり"])
    assert.equal(isGenericExpression(term), false, term);
  for (const term of ["and not", "again", "so good", "I really like", "Stuff"]) assert.equal(isGenericExpression(term), true, term);
  for (const term of ["anki", "bluemoji", "star wars"]) assert.equal(isGenericExpression(term), false, term);
});

test("材料の投稿は uri を持っていれば残す。選び方・並び・本文は uri の有無で変わらない", () => {
  const uri = (i: number) => `at://did:plc:alice/com.suibari.nagi.post/${i}`;
  const posts = [
    post("二番目", 2, "2026-03-01T00:30:00+09:00"),
    post("一番目", 3, "2026-01-31T23:30:00+09:00"),
    post("マイナス", -2, "2026-02-01T12:00:00+09:00"),
    ...positives(4),
  ];
  const withUri = posts.map((p, i) => ({ ...p, uri: uri(i) }));
  const plain = selectBuzzwordPosts({ ...base, posts });
  const linked = selectBuzzwordPosts({ ...base, posts: withUri });
  assert.deepEqual(linked.posts.map(({ text, month }) => ({ text, month })), plain.posts);
  assert.ok(plain.posts.every((p) => !("uri" in p)));
  assert.deepEqual(linked.posts.slice(0, 2), [
    { text: "一番目", month: 1, uri: uri(1) },
    { text: "二番目", month: 3, uri: uri(0) },
  ]);
  // 上限で間引くときも、間引き方は uri の有無で変わらない。
  const many = Array.from({ length: BUZZWORD_MAX_POSTS + 37 }, (_, i) => ({
    ...post(`投稿${i}`, 2, new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString()),
    uri: uri(i),
  }));
  const spreadLinked = selectBuzzwordPosts({ ...base, posts: many }).posts;
  const spreadPlain = selectBuzzwordPosts({ ...base, posts: many.map(({ uri: _uri, ...rest }) => rest) }).posts;
  assert.equal(spreadLinked.length, BUZZWORD_MAX_POSTS);
  assert.deepEqual(spreadLinked.map(({ text, month }) => ({ text, month })), spreadPlain);
  assert.ok(spreadLinked.every((p) => p.uri === uri(Number(p.text.slice(2)))));
});

test("代表ポストは、その言葉が出てくる材料の投稿のうちいちばん古いもの。uri の無い材料からは付けない", () => {
  const uri = (rkey: string) => `at://did:plc:alice/com.suibari.nagi.post/${rkey}`;
  const posts: BuzzwordPost[] = [
    // 材料の並びが崩れていても、月で古いほうを選ぶ。
    { text: "おはしゅけ〜", month: 5, uri: uri("may") },
    { text: "おはしゅけ！今日もいい天気", month: 1, uri: uri("jan-1") },
    { text: "おはしゅけ。二回目", month: 1, uri: uri("jan-2") },
    { text: "チンアナゴハットをかぶった", month: 2 },
    { text: "カセットフーフー", month: 3 },
    { text: "またカセットフーフー", month: 4, uri: uri("apr") },
  ];
  const candidates = collectBuzzwordCandidates(
    [
      { expression: "おはしゅけ", kind: "あいさつ" },
      { expression: "チンアナゴハット", kind: "変な名前・呼び方" },
      { expression: "カセットフーフー", kind: "口ぐせ・語尾" },
    ],
    posts,
  );
  const byTerm = Object.fromEntries(candidates.map((c) => [c.term, c]));
  assert.equal(byTerm["おはしゅけ"].postUri, uri("jan-1"));
  assert.equal("postUri" in byTerm["チンアナゴハット"], false);
  // uri を持たない古い材料は飛ばし、uri を持ついちばん古いものにする。
  assert.equal(byTerm["カセットフーフー"].postUri, uri("apr"));
  // 選考の並べ替えに使う値は変わらない。
  assert.deepEqual(candidates.map((c) => [c.term, c.posts, c.months]), [
    ["おはしゅけ", 3, [1, 5]],
    ["カセットフーフー", 2, [3, 4]],
    ["チンアナゴハット", 1, [2]],
  ]);
});

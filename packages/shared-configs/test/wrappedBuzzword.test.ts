import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUZZWORD_MAX_CANDIDATES,
  buildBuzzwordBackground,
  completeFragment,
  extractEmoticons,
  extractHashtags,
  mentionsSelf,
  isGenericExpression,
  extractKaomoji,
  buzzwordExcerpt,
  extractBuzzwordPhrases,
  extractBuzzwordTerms,
  isNegativeTerm,
  pickBuzzwordCandidates,
  type WrappedPostInput,
  type WrappedWeek,
} from "../src/index.js";

const post = (text: string, valence: number | null, iso: string): WrappedPostInput => ({
  text,
  valence,
  createdAt: new Date(iso),
});

const base = { timeZone: "Asia/Tokyo", japanese: true, weeks: [] as WrappedWeek[] };

test("ポジティブな投稿でよく使った言葉を、出てきた投稿の多い順に拾う（SEASON-23）", () => {
  const posts = [
    post("カレー作った！おいしい", 3, "2026-03-01T12:00:00+09:00"),
    post("今日もカレー。カレーカレー", 2, "2026-04-01T12:00:00+09:00"),
    post("カレーの日", 1, "2026-05-01T12:00:00+09:00"),
    post("散歩たのしい", 2, "2026-06-01T07:00:00+09:00"),
    post("散歩してきた", 2, "2026-06-02T07:00:00+09:00"),
    post("散歩日和", 3, "2026-06-03T07:00:00+09:00"),
    post("散歩でねこ", 3, "2026-06-04T07:00:00+09:00"),
  ];
  const { candidates } = pickBuzzwordCandidates({ ...base, posts });
  assert.deepEqual(
    candidates.map((c) => c.term),
    ["散歩", "カレー"],
  );
  // 同じ投稿で何度使っても1回。
  assert.equal(candidates[1].excerpts.length, 3);
  assert.deepEqual(candidates[0].months, [6]);
  assert.equal(candidates[0].timeOfDay, "morning");
  assert.deepEqual(candidates[1].months, [3, 4, 5]);
});

test("ポジティブな投稿が少なすぎれば候補を出さない", () => {
  const posts = [
    post("カレー", 3, "2026-03-01T12:00:00+09:00"),
    post("カレー", 3, "2026-03-02T12:00:00+09:00"),
    post("カレー", 3, "2026-03-03T12:00:00+09:00"),
    post("カレー", 3, "2026-03-04T12:00:00+09:00"),
    post("カレー", null, "2026-03-05T12:00:00+09:00"),
    post("カレー", -2, "2026-03-06T12:00:00+09:00"),
  ];
  assert.deepEqual(pickBuzzwordCandidates({ ...base, posts }).candidates, []);
});

test("気分が読めない・マイナスの投稿だけの言葉は候補にしない", () => {
  const posts = [
    ...Array.from({ length: 5 }, (_, i) => post(`散歩${i}`, 2, `2026-06-0${i + 1}T07:00:00+09:00`)),
    ...Array.from({ length: 6 }, (_, i) => post("会議", null, `2026-07-0${i + 1}T10:00:00+09:00`)),
  ];
  assert.equal(
    pickBuzzwordCandidates({ ...base, posts }).candidates.some((c) => c.term === "会議"),
    false,
  );
});

test("マイナスの投稿でもよく使う言葉は外す", () => {
  const posts = [
    ...Array.from({ length: 4 }, (_, i) => post("仕事おわった", 2, `2026-06-0${i + 1}T20:00:00+09:00`)),
    ...Array.from({ length: 2 }, (_, i) => post("仕事きつい", -3, `2026-07-0${i + 1}T20:00:00+09:00`)),
    ...Array.from({ length: 3 }, (_, i) => post("ドーナツ", 3, `2026-08-0${i + 1}T20:00:00+09:00`)),
  ];
  const terms = pickBuzzwordCandidates({ ...base, posts }).candidates.map((c) => c.term);
  assert.equal(terms.includes("仕事"), false);
  assert.equal(terms.includes("ドーナツ"), true);
});

test("つらい週によく使っていた言葉は、その投稿がポジティブでも外す", () => {
  // 2026-02-02 の週は中央値 -2 のつらい週。
  const weeks: WrappedWeek[] = [{ start: "2026-02-02", median: -2, q1: -3, q3: 1 }];
  const posts = [
    post("ココア飲んだ", 1, "2026-02-03T22:00:00+09:00"),
    post("ココアあったかい", 1, "2026-02-04T22:00:00+09:00"),
    post("ココアで一息", 2, "2026-03-10T22:00:00+09:00"),
    post("ねこかわいい", 3, "2026-05-01T20:00:00+09:00"),
    post("ねこかわいい", 3, "2026-05-02T20:00:00+09:00"),
  ];
  const terms = pickBuzzwordCandidates({ ...base, weeks, posts }).candidates.map((c) => c.term);
  assert.equal(terms.includes("ココア"), false);
  assert.equal(terms.includes("かわいい"), false); // 2件しかない
});

test("否定的な言葉そのものは気分によらず外す", () => {
  assert.equal(isNegativeTerm("疲れた"), true);
  assert.equal(isNegativeTerm("しんどい"), true);
  assert.equal(isNegativeTerm("tired"), true);
  assert.equal(isNegativeTerm("カレー"), false);
  assert.equal(isNegativeTerm("ご機嫌"), false);
  const posts = Array.from({ length: 6 }, (_, i) => post("疲れたけど楽しかった", 2, `2026-06-0${i + 1}T20:00:00+09:00`));
  const terms = pickBuzzwordCandidates({ ...base, posts }).candidates.map((c) => c.term);
  assert.equal(terms.includes("疲れた"), false);
});

test("候補は上限まで", () => {
  const words =
    "カレー 散歩 映画 音楽 読書 旅行 写真 料理 珈琲 紅茶 公園 図書館 自転車 温泉 花火 紅葉 桜 雪景色 海辺 山登り 将棋 囲碁 釣り 盆栽 落語 俳句 茶道 書道 陶芸 登山 水族館 動物園 美術館 博物館 天体観測 編み物 刺繍 水彩画 油絵 写経 座禅 尺八 琴 三味線".split(" ");
  const posts = words.flatMap((word, w) =>
    Array.from({ length: 3 }, (_, i) => post(word, 2, `2026-06-${String(i + 1).padStart(2, "0")}T${String(w % 24).padStart(2, "0")}:00:00+09:00`)),
  );
  assert.equal(pickBuzzwordCandidates({ ...base, posts }).candidates.length, BUZZWORD_MAX_CANDIDATES);
});

test("抜粋は言葉の前後を切り出し、URLとメンションを除く", () => {
  const long = `${"あ".repeat(80)}カレーを作った${"い".repeat(80)} https://example.com @someone.bsky.social`;
  const excerpt = buzzwordExcerpt(long, "カレー");
  assert.match(excerpt, /^…あ+カレーを作ったい+…$/);
  assert.equal(excerpt.includes("example.com"), false);
  assert.equal(buzzwordExcerpt("Coffee time", "coffee"), "Coffee time");
});

test("続けて書かれたカタカナの語は1つの言葉にする", () => {
  assert.deepEqual(extractBuzzwordTerms("MGSDのガンダム！ポケモンカードゲーム楽しい"), [
    "mgsd",
    "ガンダム",
    "ポケモンカードゲーム",
    "楽しい",
  ]);
  assert.equal(extractBuzzwordTerms("ガンダムかっこいい").includes("ガンダム"), true);
  assert.equal(extractBuzzwordTerms("ガンダムかっこいい").includes("ガン"), false);
  assert.equal(extractBuzzwordTerms("音楽プレーヤー").includes("プレーヤー"), true);
});

test("誰でも使う汎用的なポジティブワードは候補にしない", () => {
  const posts = Array.from({ length: 6 }, (_, i) =>
    post("好き！ありがとう、楽しい。つながりと肯定。ドーナツ", 3, `2026-06-0${i + 1}T20:00:00+09:00`),
  );
  const terms = pickBuzzwordCandidates({ ...base, posts }).candidates.map((c) => c.term);
  for (const generic of ["好き", "ありがとう", "楽しい", "つながり", "肯定"]) assert.equal(terms.includes(generic), false, generic);
  assert.equal(terms.includes("ドーナツ"), true);
});

test("単語だけでなく短い言い回しも候補にする", () => {
  assert.equal(extractBuzzwordPhrases("今日もカレーうどん食べた").includes("カレーうどん"), true);
  // ひらがなだけの短い切れ端は言い回しにしない。
  assert.equal(extractBuzzwordPhrases("それはそう").some((p) => [...p].length < 5 && /^[ぁ-ん]+$/.test(p)), false);
});

test("ほかの利用者があまり使わない言葉に珍しさを付け、よく使う言葉は候補にしない", () => {
  const posts = [
    ...Array.from({ length: 5 }, (_, i) => post("ご飯おいしかった", 2, `2026-06-0${i + 1}T12:00:00+09:00`)),
    ...Array.from({ length: 3 }, (_, i) => post("盆栽の手入れ", 2, `2026-07-0${i + 1}T12:00:00+09:00`)),
  ];
  const others = Array.from({ length: 20 }, (_, i) => ({ did: `did:plc:other${i}`, text: "ご飯たべた" }));
  const background = buildBuzzwordBackground([...others, ...posts.map((p) => ({ did: "did:plc:me", text: p.text }))]);
  const { candidates } = pickBuzzwordCandidates({ ...base, posts, background });
  const nuka = candidates.findIndex((c) => c.term.startsWith("盆栽"));
  const gohan = candidates.findIndex((c) => c.term === "ご飯");
  assert.ok(nuka >= 0, JSON.stringify(candidates.map((c) => c.term)));
  assert.equal(candidates[nuka].rarity, "only");
  // ほかの利用者もよく使う言葉は候補にしない。
  assert.equal(gohan, -1);
});

test("片方がもう片方を含み、出てくる投稿の数が近い言葉は長いほうだけ残す", () => {
  const posts = [
    ...Array.from({ length: 4 }, (_, i) => post("カレーうどん！", 2, `2026-06-0${i + 1}T12:00:00+09:00`)),
    ...Array.from({ length: 4 }, (_, i) => post("カレー", 2, `2026-07-0${i + 1}T12:00:00+09:00`)),
  ];
  const terms = pickBuzzwordCandidates({ ...base, posts }).candidates.map((c) => c.term);
  // 「カレーうどん」は4件、「カレー」は8件で数が離れているので両方残る。
  assert.deepEqual([...terms].sort(), ["カレー", "カレーうどん"]);
  const same = Array.from({ length: 4 }, (_, i) => post("カレーうどん！", 2, `2026-06-0${i + 1}T12:00:00+09:00`));
  assert.deepEqual(pickBuzzwordCandidates({ ...base, posts: [...same, post("ドーナツ", 2, "2026-08-01T12:00:00+09:00")] }).candidates.map((c) => c.term), ["カレーうどん"]);
});

test("活用の途中で切れた言い回しは拾わない", () => {
  const phrases = extractBuzzwordPhrases("仕事おわった。ぬか漬けを仕込んだ。Nagiを使ってみた");
  assert.equal(phrases.some((p) => p.endsWith("おわっ") || p.endsWith("仕込") || p.endsWith("を使")), false);
  // 文の書き出し（「自分は〜」「この〜」）は言い回しにしない。
  assert.deepEqual(extractBuzzwordPhrases("自分はBluesky派。この記事よかった").filter((p) => /^(自分|この)/.test(p)), []);
});

test("作品名などの途中で切れた言葉は、どの投稿でも同じ続きなら続きまでつなぐ", () => {
  assert.equal(completeFragment("超かぐ", ["超かぐや姫を観たい", "超かぐや姫たのしみ", "やっぱり超かぐや姫"]), "超かぐや姫");
  // 続きがばらばら、または助詞だけなら伸ばさない。
  assert.equal(completeFragment("超かぐ", ["超かぐや姫", "超かぐら"]), "超かぐ");
  assert.equal(completeFragment("ほんとすき", ["ほんとすきって", "ほんとすきって"]), "ほんとすき");
  assert.equal(completeFragment("カレー", ["カレー作った", "カレー作る"]), "カレー");
  // 英字とかなの境目で切れた頭も、どの投稿でも同じならつなぐ。助詞（ひらがな）はつながない。
  assert.equal(completeFragment("たんのお部屋", ["botたんのお部屋に行った", "今日もbotたんのお部屋"]), "botたんのお部屋");
  assert.equal(completeFragment("カレー", ["今日のカレー", "夜のカレー"]), "カレー");
});

test("顔文字も候補にする", () => {
  assert.deepEqual(extractKaomoji("できた(｀・ω・´)ｷﾘｯ 明日も(笑) (これは普通の補足です)"), ["(｀・ω・´)", "(笑)"]);
  const posts = Array.from({ length: 5 }, (_, i) => post("ラーメンうまい(*´ω`*)", 2, `2026-06-0${i + 1}T12:00:00+09:00`));
  const terms = pickBuzzwordCandidates({ ...base, posts }).candidates.map((c) => c.term);
  assert.equal(terms.includes("(*´ω`*)"), true);
});

test("言い回し・顔文字は、同じくらいの名詞より前に並べる", () => {
  const posts = [
    ...Array.from({ length: 4 }, (_, i) => post("ガジェット買った", 2, `2026-06-0${i + 1}T12:00:00+09:00`)),
    ...Array.from({ length: 4 }, (_, i) => post("おやつ会議！", 2, `2026-07-0${i + 1}T12:00:00+09:00`)),
  ];
  const terms = pickBuzzwordCandidates({ ...base, posts }).candidates.map((c) => c.term);
  const phrase = terms.findIndex((t) => t.endsWith("会議"));
  assert.ok(phrase >= 0 && phrase < terms.indexOf("ガジェット"), JSON.stringify(terms));
});

test("文をつなぐだけの言葉は候補にしない", () => {
  const posts = Array.from({ length: 5 }, (_, i) =>
    post("ちなみにこれは自分にとって、という点で、を通じてドーナツ", 2, `2026-06-0${i + 1}T12:00:00+09:00`),
  );
  const terms = pickBuzzwordCandidates({ ...base, posts }).candidates.map((c) => c.term);
  for (const word of ["ちなみに", "にとって", "という点", "を通じて"]) assert.equal(terms.includes(word), false, word);
});

test("短いほうを単独でも使っていれば、略し方として両方残す", () => {
  const posts = [
    ...Array.from({ length: 4 }, (_, i) => post("超かぐや姫を観たい", 2, `2026-06-0${i + 1}T12:00:00+09:00`)),
    post("もちろん超かぐも楽しみ", 2, "2026-07-01T12:00:00+09:00"),
  ];
  const terms = pickBuzzwordCandidates({ ...base, posts }).candidates.map((c) => c.term);
  assert.equal(terms.includes("超かぐ"), true, JSON.stringify(terms));
  assert.equal(terms.includes("超かぐや姫"), true, JSON.stringify(terms));
});

test("Nagi と botたん自身の名前は候補にしない", () => {
  const posts = Array.from({ length: 5 }, (_, i) =>
    post("botたんのお部屋でNagiを触った。ドーナツ", 2, `2026-06-0${i + 1}T12:00:00+09:00`),
  );
  const terms = pickBuzzwordCandidates({ ...base, posts }).candidates.map((c) => c.term);
  assert.equal(terms.some((t) => /botたん|nagi/.test(t)), false, JSON.stringify(terms));
  // 名前のすぐあとに来る言葉も、botたん自身の話の切れ端なので候補にしない。
  assert.equal(terms.includes("お部屋"), false, JSON.stringify(terms));
  assert.equal(terms.includes("ドーナツ"), true);
});

test("汎用語と強調・決まり文句だけの言い回しは、その人しか書かない形でも候補にしない", () => {
  for (const term of ["好きすぎる", "ほんとすき", "とてもいい", "すぎて草", "みたいな感じ", "かもだけど", "おもしろい", "してやる", "みなさんよろしくお願い"])
    assert.equal(isGenericExpression(term), true, term);
  for (const term of ["超かぐ", "ぬか床", "プリン会議", "チンアナゴハット", "(*´ω`*)"])
    assert.equal(isGenericExpression(term), false, term);
});

test("ほかの人もよく使う単語だけを組み合わせた言い回しは候補にしない", () => {
  const posts = Array.from({ length: 5 }, (_, i) => post("ゲームのアイデア出し。チンアナゴハット", 2, `2026-06-0${i + 1}T12:00:00+09:00`));
  const others = Array.from({ length: 20 }, (_, i) => ({ did: `did:plc:other${i}`, text: "ゲームとアイデア" }));
  const background = buildBuzzwordBackground([...others, ...posts.map((p) => ({ did: "did:plc:me", text: p.text }))]);
  const terms = pickBuzzwordCandidates({ ...base, posts, background }).candidates.map((c) => c.term);
  assert.equal(terms.includes("ゲームのアイデア"), false, JSON.stringify(terms));
  assert.equal(terms.some((t) => t.includes("チンアナゴハット")), true, JSON.stringify(terms));
});

test("ほかの人も使う作品名でも、本人がよく話題にしていれば少しだけ候補に残す", () => {
  const posts = [
    ...Array.from({ length: 6 }, (_, i) => post("スターウォーズ観た", 2, `2026-06-0${i + 1}T12:00:00+09:00`)),
    ...Array.from({ length: 3 }, (_, i) => post("チンアナゴハット", 2, `2026-07-0${i + 1}T12:00:00+09:00`)),
  ];
  const others = Array.from({ length: 20 }, (_, i) => ({ did: `did:plc:other${i}`, text: "スターウォーズ観た" }));
  const background = buildBuzzwordBackground([...others, ...posts.map((p) => ({ did: "did:plc:me", text: p.text }))]);
  const { candidates } = pickBuzzwordCandidates({ ...base, posts, background });
  const yugioh = candidates.find((c) => c.term === "スターウォーズ");
  assert.equal(yugioh?.rarity, "common", JSON.stringify(candidates.map((c) => c.term)));
  // 本人だけの言葉が先、ほかの人も使う名前は後ろ。
  assert.ok(candidates.findIndex((c) => c.term.includes("チンアナゴ")) < candidates.indexOf(yugioh!));
});

test("4語までのフレーズも言い回しとして拾う", () => {
  assert.equal(extractBuzzwordPhrases("今日もぬいぐるみと一緒に寝る").some((p) => p.includes("一緒に寝る")), true);
});

test("よく使われる英単語だけの言葉や言い回しは候補にしない", () => {
  for (const term of ["and not", "again", "so good", "I really like", "Stuff"]) assert.equal(isGenericExpression(term), true, term);
  for (const term of ["anki", "bluemoji", "star wars"]) assert.equal(isGenericExpression(term), false, term);
});

test("言葉の途中や、呼び方・形式名詞・形容詞のあとから始まる切れ端は言い回しにしない", () => {
  assert.equal(extractBuzzwordPhrases("艦これの方はE5まで").some((p) => p.startsWith("方")), false);
  assert.equal(extractBuzzwordPhrases("ルーチェちゃんがまじ可愛い").some((p) => p.startsWith("ちゃん")), false);
  assert.equal(extractBuzzwordPhrases("早い時刻の出勤日です").some((p) => p.startsWith("時刻")), false);
  assert.equal(extractBuzzwordPhrases("早い時刻の出勤日です").includes("出勤"), false);
  assert.ok(extractBuzzwordPhrases("おやつ会議！").includes("おやつ会議"));
  assert.equal(extractBuzzwordPhrases("艦これの方は進んだ").includes("艦これの方"), false);
});

test("続きを伸ばすときに、送りがなの手前で切れる形にはしない", () => {
  const texts = ["投稿しますのでみなさんよろしくお願いします", "始めますのでみなさんよろしくお願いします🙇"];
  assert.equal(completeFragment("みなさんよろしく", texts), "みなさんよろしく");
  assert.equal(completeFragment("超かぐ", ["超かぐや姫を観た", "超かぐや姫を観たい"]), "超かぐや姫");
});

test("その人のハッシュタグと英語圏の顔文字も候補の単位にする", () => {
  assert.deepEqual(extractHashtags("おはよう #月曜日撲滅委員会 と #Nagiラーメン部。"), ["#月曜日撲滅委員会", "#nagiラーメン部"]);
  assert.deepEqual(extractEmoticons("so cute =w= and >_< but not a=w=b"), ["=w=", ">_<"]);
  // Nagi の部活のタグは残し、名前だけのタグは除く。
  assert.equal(mentionsSelf("#nagiラーメン部"), false);
  assert.equal(mentionsSelf("#nagi"), true);
  assert.equal(mentionsSelf("#nagi開発部"), true);
  assert.equal(mentionsSelf("#botたん開発部"), true);
  assert.equal(mentionsSelf("#全肯定botたん"), true);
  assert.equal(mentionsSelf("botたんのお部屋"), true);
});

test("ポジティブな投稿が少ない人は、2件の投稿に出た言葉から拾う", () => {
  const posts = [
    post("leading scientists around GAMMA is so fun =w=", 2, "2026-03-01T12:00:00+09:00"),
    post("GAMMA mod pack is neat =w=", 2, "2026-04-01T12:00:00+09:00"),
    post("hello there", 1, "2026-05-01T12:00:00+09:00"),
    post("nice weather", 1, "2026-06-01T12:00:00+09:00"),
    post("so true", 1, "2026-07-01T12:00:00+09:00"),
  ];
  const terms = pickBuzzwordCandidates({ ...base, japanese: false, posts }).candidates.map((c) => c.term);
  assert.ok(terms.includes("gamma"), JSON.stringify(terms));
  assert.ok(terms.includes("=w="), JSON.stringify(terms));
  // ありふれた英単語は残さない。
  assert.equal(terms.some((t) => ["so", "is", "neat", "fun"].includes(t)), false, JSON.stringify(terms));
});

test("ポジティブな投稿が少ない人は中立の投稿も材料にするが、ポジティブな投稿に一度も出ない言葉は拾わない", () => {
  const posts = [
    post("GAMMA is great", 2, "2026-03-01T12:00:00+09:00"),
    post("playing GAMMA again tonight", null, "2026-03-02T12:00:00+09:00"),
    post("nix config time", null, "2026-03-03T12:00:00+09:00"),
    post("nix rebuild done", 0, "2026-03-04T12:00:00+09:00"),
    ...Array.from({ length: 4 }, (_, i) => post(`hello ${i}`, 1, `2026-04-0${i + 1}T12:00:00+09:00`)),
  ];
  const terms = pickBuzzwordCandidates({ ...base, japanese: false, posts }).candidates.map((c) => c.term);
  assert.ok(terms.includes("gamma"), JSON.stringify(terms));
  assert.equal(terms.includes("nix"), false, JSON.stringify(terms));
});

test("ハッシュタグの抜粋には、そのタグを書かれた形で残す", () => {
  assert.match(buzzwordExcerpt("今日の工作 #Nagi工作部 https://example.com", "#nagi工作部"), /#Nagi工作部/);
});

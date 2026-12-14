import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildBuzzwordCommentInstruction,
  buildBuzzwordCommentMaterial,
  buildBuzzwordPickCandidates,
  buildBuzzwordPickInstruction,
  buzzwordCommentProblem,
  buzzwordDisplay,
  buildBuzzwordOrdinaryInstruction,
  dropJoinedPicks,
  dropOrdinaryPicks,
  picksFromRatings,
} from "../src/ai/generateWrappedBuzzwords.js";

const input = {
  japanese: true,
  candidates: [
    { term: "カレー", excerpts: ["休みの日にカレー作った！"], months: [3, 4], timeOfDay: "evening" as const },
    { term: "散歩", excerpts: ["朝の散歩きもちいい"], months: [6], rarity: "only" as const },
  ],
};

test("選考の候補は番号つきで、本人の抜粋は指示のあとに置く", () => {
  const instruction = buildBuzzwordPickInstruction(input);
  const candidates = buildBuzzwordPickCandidates(input);
  assert.match(instruction, /すべての候補について/);
  assert.match(instruction, /人の名前/);
  assert.equal(instruction.includes("休みの日"), false);
  assert.match(candidates, /1\. 「カレー」\n（よく使った月: 3月・4月 \/ よく使った時間帯: 夕方〜夜）\n- 休みの日にカレー作った！/);
  assert.match(candidates, /2\. 「散歩」\n（珍しさ: Nagi でこの人しか使っていない \/ よく使った月: 6月）/);
  // 汎用的なポジティブワードを避け、その人らしい言葉を狙わせる。
  assert.match(instruction, /誰でも使う汎用的な言葉/);
  assert.match(instruction, /「好き」「ありがとう」「楽しい」/);
  assert.match(instruction, /くすっと/);
});

test("一言は委員長の選評として、言葉の説明・使われ方・選んだ理由の順に書かせる", () => {
  const instruction = buildBuzzwordCommentInstruction({ japanese: true, grand: true });
  assert.match(instruction, /選考委員長/);
  assert.match(instruction, /言葉の説明[\s\S]*使われ方[\s\S]*選んだ理由/);
  assert.match(instruction, /敬語にしない/);
});

test("一言の指示は大賞とノミネートで書き分け、数字を禁じる", () => {
  assert.match(buildBuzzwordCommentInstruction({ japanese: true, grand: true }), /大賞おめでとう/);
  assert.match(buildBuzzwordCommentInstruction({ japanese: true, grand: false }), /さらっと/);
  assert.match(buildBuzzwordCommentInstruction({ japanese: false, grand: false }), /英語/);
  assert.match(buildBuzzwordCommentInstruction({ japanese: true, grand: true }), /数字・回数・順位を書かない/);
  assert.match(buildBuzzwordCommentMaterial(input.candidates[0]), /「カレー」/);
});

test("一言の検査", () => {
  const ok = "「カレー」は、あなたがお休みの日にスパイスから作る定番ごはんだよ。できあがるたびにうれしそうに報告してたね。週末の楽しみが詰まった言葉として選んだよ、大賞おめでとう！";
  assert.equal(buzzwordCommentProblem(ok, true), undefined);
  assert.equal(buzzwordCommentProblem("「カレー」は休日の定番ごはんだよ。カレーを30回も作ってたね、すごいよ！おめでとう", true), "number");
  assert.equal(
    buzzwordCommentProblem("「超かぐ」は映画の略し方だね。MX4D版や4DXで観たいってワクワクしてたよ。略し方のかわいさで選んだよ！", true),
    undefined,
  );
  assert.equal(buzzwordCommentProblem("いちばん多く使った言葉だね、カレー大好きなんだね！", true), "counted");
  assert.equal(buzzwordCommentProblem("「カレー」は休日の定番ごはんです。休みの日にスパイスから作っては報告していましたね。おめでとうございます", true), "polite");
  assert.equal(buzzwordCommentProblem("一言：カレーが好きなんだね、休みの日はいつもカレー！", true), "meta leaked");
  assert.equal(buzzwordCommentProblem("短い", true), "length");
  assert.equal(buzzwordCommentProblem("`カレー`は休日のごちそうだよ。休みの日にスパイスから作っては報告してたね。香りまで届きそうな報告ぶりで選んだよ！", true), "markdown");
  assert.equal(buzzwordCommentProblem("TRPGのネタに仕込んでる君の遊び心、最高に面白いよ！", true), "pronoun");
  assert.equal(buzzwordCommentProblem("「カレー」は休日のごちそうだよ。カレーへの愛がたっぷり伝わってくるよ。大賞おめでとう！", true), "generic");
  assert.equal(buzzwordCommentProblem("「カレー」は休日のごちそうだよ。毎日の暮らしがクリエイティブだね、すてきな言葉だから選んだよ！", true), "generic");
  assert.equal(buzzwordCommentProblem("Curry is your weekend go-to dish. You shared it every time a new pot came out of the kitchen, and that cozy joy is why it won!", false), undefined);
  assert.equal(buzzwordCommentProblem("Curry is your weekend go-to dish. You shared it on 休みの日 every time a new pot came out of the kitchen!", false), "english has japanese");
});

test("ネガティブな場面や比較に触れた一言は通さない", () => {
  assert.equal(buzzwordCommentProblem("仕事の憂鬱を吹き飛ばしたいときに使ってたんだね、えらいよ！", true), "negative");
  assert.equal(buzzwordCommentProblem("自分の作品と比べながら、新しいのを買うときに使ってたね！", true), "negative");
  assert.equal(buzzwordCommentProblem("「カレー」は休日のごちそうだよ。ご機嫌な休日にカレーを作るとき、いつもこの言葉だったね！あなたの週末の顔として選んだよ。", true), undefined);
});

test("ふだん続けて書く言葉は、先に選んだほうだけ残す", () => {
  const candidates = [
    { term: "音楽", excerpts: ["新しい音楽プレーヤー届いた", "音楽プレーヤーで散歩", "音楽聴きながら作業"], months: [] },
    { term: "プレーヤー", excerpts: ["新しい音楽プレーヤー届いた", "音楽プレーヤーで散歩", "プレーヤーの構造"], months: [] },
    { term: "散歩", excerpts: ["音楽プレーヤーで散歩", "朝の散歩"], months: [] },
  ];
  assert.deepEqual(dropJoinedPicks([2, 1, 3], candidates), [2, 3]);
});

test("表示する形は、抜粋に実際に出てきて候補と重なるときだけ使う", () => {
  const candidate = { term: "うどん食べた", excerpts: ["今日もカレーうどん食べた！"], months: [1] };
  assert.equal(buzzwordDisplay(candidate, "カレーうどん"), "カレーうどん");
  assert.equal(buzzwordDisplay(candidate, "「うどん」"), "うどん");
  // 抜粋に無い言葉や、候補と重ならない言葉は使わない。
  assert.equal(buzzwordDisplay(candidate, "うどん大好き"), "うどん食べた");
  assert.equal(buzzwordDisplay(candidate, "今日も"), "うどん食べた");
  assert.equal(buzzwordDisplay(candidate, undefined), "うどん食べた");
  // 単語の途中で切れた形は使わない。
  assert.equal(
    buzzwordDisplay({ term: "一日よろしく", excerpts: ["今日も一日よろしくお願いします"], months: [1] }, "一日よろしくお願"),
    "一日よろしく",
  );
  assert.equal(buzzwordDisplay({ term: "ローカルllm", excerpts: ["ローカルLLMで遊ぶ"], months: [1] }, undefined), "ローカルLLM");
  // 大文字・小文字は抜粋の形にそろえる。
  assert.equal(buzzwordDisplay({ term: "mgsd", excerpts: ["MGSDのガンダム"], months: [1] }, "mgsd"), "MGSD");
});

test("評価から、口ぐせ・ニッチな名前を優先し、有名な名前は後回しにして並べる", () => {
  const candidates = ["好きすぎる", "アイデア", "遊戯王", "グラボ", "ドットコム", "愚痴"].map((term) => ({
    term,
    excerpts: [`${term}の話`],
    months: [1],
  }));
  const picks = picksFromRatings(
    [
      { number: 1, kind: "口ぐせ", fun: 4, display: "好きすぎる" },
      { number: 2, kind: "汎用", fun: 5, display: "アイデア" },
      { number: 3, kind: "有名", fun: 5, display: "遊戯王" },
      { number: 4, kind: "ニッチ", fun: 2, display: "グラボ" },
      { number: 5, kind: "ニッチ", fun: 4, display: "ドットコム" },
      { number: 6, kind: "除外", fun: 5, display: "愚痴" },
      { number: 99, kind: "口ぐせ", fun: 5, display: "x" },
    ],
    candidates,
  );
  // 有名な作品名は大賞にせず、ノミネートの2つ目（3語目）に入る。
  assert.deepEqual(picks.map((p) => p.display), ["好きすぎる", "ドットコム", "遊戯王"]);
  // 普通の言葉として外したり、一言が書けなかったりしたときの次点まで返す（最大8つ）。
  const many = Array.from({ length: 10 }, (_, i) => ({ term: `作品${"あいうえおかきくけこ"[i]}`, excerpts: [`作品${"あいうえおかきくけこ"[i]}`], months: [1] }));
  assert.equal(picksFromRatings(many.map((_, i) => ({ number: i + 1, kind: "ニッチ", fun: 4 })), many).length, 8);
  assert.deepEqual(picksFromRatings(undefined, candidates), []);
  assert.deepEqual(picksFromRatings([{ number: 2, kind: "汎用", fun: 5 }], candidates), []);
});

test("珍しさで並べ替え、その人しか使っていない言葉を強く優先する", () => {
  const candidates = [
    { term: "口ぐせA", excerpts: ["口ぐせAだよ"], months: [1], rarity: "rare" as const },
    { term: "ニッチB", excerpts: ["ニッチBだよ"], months: [1], rarity: "only" as const },
  ];
  const picks = picksFromRatings(
    [
      { number: 1, kind: "口ぐせ", fun: 5, display: "口ぐせA" },
      { number: 2, kind: "ニッチ", fun: 4, display: "ニッチB" },
    ],
    candidates,
  );
  // 口ぐせA: 5+2+1=8、ニッチB: 4+0+3=7 → 口ぐせAが先。fun が同じなら only が勝つ。
  assert.deepEqual(picks.map((p) => p.display), ["口ぐせA", "ニッチB"]);
  const tie = picksFromRatings(
    [
      { number: 1, kind: "ニッチ", fun: 4, display: "口ぐせA" },
      { number: 2, kind: "ニッチ", fun: 4, display: "ニッチB" },
    ],
    candidates,
  );
  assert.deepEqual(tie.map((p) => p.display), ["ニッチB", "口ぐせA"]);
});

test("片方がもう片方を含む言葉は、短いほう（略し方）を1つだけ残す", () => {
  const candidates = [
    { term: "超かぐや姫", excerpts: ["超かぐや姫を観たい"], months: [1], rarity: "only" as const },
    { term: "ドットコム", excerpts: ["ドットコムを取る"], months: [1], rarity: "only" as const },
    { term: "超かぐ", excerpts: ["超かぐも楽しみ"], months: [1], rarity: "rare" as const },
  ];
  const picks = picksFromRatings(
    [
      { number: 1, kind: "ニッチ", fun: 5, display: "超かぐや姫" },
      { number: 2, kind: "ニッチ", fun: 4, display: "ドットコム" },
      { number: 3, kind: "口ぐせ", fun: 4, display: "超かぐ" },
    ],
    candidates,
  );
  assert.deepEqual(picks.map((p) => p.display), ["超かぐ", "ドットコム"]);
});

test("大事な作品名は1つだけ、2つ目のノミネートの位置に入れる", () => {
  const candidates = ["口ぐせA", "ニッチB", "ニッチC", "作品D", "作品E"].map((term) => ({
    term,
    excerpts: [`${term}の話`],
    months: [1],
    rarity: "only" as const,
  }));
  const ratings = [
    { number: 1, kind: "口ぐせ", fun: 4, display: "口ぐせA" },
    { number: 2, kind: "ニッチ", fun: 4, display: "ニッチB" },
    { number: 3, kind: "ニッチ", fun: 4, display: "ニッチC" },
    { number: 4, kind: "有名", fun: 5, display: "作品D" },
    { number: 5, kind: "有名", fun: 4, display: "作品E" },
  ];
  assert.deepEqual(picksFromRatings(ratings, candidates).map((p) => p.display), ["口ぐせA", "ニッチB", "作品D", "ニッチC"]);
  assert.deepEqual(picksFromRatings(ratings, candidates).filter((p) => p.favorite).map((p) => p.display), ["作品D"]);
  // 大事さが足りなければ入れない。
  const low = ratings.map((r) => (r.kind === "有名" ? { ...r, fun: 3 } : r));
  assert.deepEqual(picksFromRatings(low, candidates).map((p) => p.display), ["口ぐせA", "ニッチB", "ニッチC"]);
  // ほかに1語しかなければ2語目。
  assert.deepEqual(picksFromRatings([ratings[0], ratings[3]], candidates).map((p) => p.display), ["口ぐせA", "作品D"]);
  // ほかの言葉と片方がもう片方を含むなら入れない（どちら向きでも）。
  const nested = [...candidates.slice(0, 3), { ...candidates[3], term: "口ぐせA外伝" }];
  assert.deepEqual(picksFromRatings(ratings.slice(0, 4), nested).map((p) => p.display), ["口ぐせA", "ニッチB", "ニッチC"]);
});

test("表示の形に自分の名前が入る言葉は、botたん自身の話なので選ばない", () => {
  const candidates = ["ドットコム", "ぬか床"].map((term) => ({ term, excerpts: [`bot-tan${term}を見た`], months: [1], rarity: "only" as const }));
  const ratings = [
    { number: 1, kind: "口ぐせ", fun: 5, display: "bot-tanドットコム" },
    { number: 2, kind: "ニッチ", fun: 4, display: "ぬか床" },
  ];
  assert.deepEqual(picksFromRatings(ratings, candidates).map((p) => p.display), ["ぬか床"]);
  assert.equal(buzzwordDisplay(candidates[0], "bot-tanドットコム"), "ドットコム");
});

test("辞書どおりの普通の言葉は、その人しか使っていなくても後回しにする", () => {
  const candidates = ["多々", "超かぐ"].map((term) => ({ term, excerpts: [`${term}の話`], months: [1], rarity: "only" as const }));
  const ratings = [
    { number: 1, kind: "口ぐせ", fun: 5, display: "多々", ordinary: true },
    { number: 2, kind: "口ぐせ", fun: 4, display: "超かぐ", ordinary: false },
  ];
  assert.deepEqual(picksFromRatings(ratings, candidates).map((p) => p.display), ["超かぐ", "多々"]);
});

test("候補の言葉を途中で切っただけの表示は使わない", () => {
  const candidate = { term: "ここんとこ最近", excerpts: ["ここんとこ最近ずっと描いてる"], months: [1], rarity: "only" as const };
  assert.equal(buzzwordDisplay(candidate, "ここんとこ最"), "ここんとこ最近");
});

test("選んだ言葉のうち、普通の言葉と判定されたものを外す。作品名・顔文字・ハッシュタグは外さない", () => {
  const picks = [
    { pick: 1, display: "超かぐ" },
    { pick: 2, display: "多々" },
    { pick: 3, display: "遊戯王", favorite: true as const },
    { pick: 4, display: "(^o^)" },
    { pick: 5, display: "#月曜日撲滅委員会" },
  ];
  const verdicts = [1, 2, 3, 4, 5].map((number) => ({ number, ordinary: number !== 1 }));
  assert.deepEqual(dropOrdinaryPicks(picks, verdicts).map((p) => p.display), ["超かぐ", "遊戯王", "(^o^)", "#月曜日撲滅委員会"]);
  // 判定が壊れていれば何も外さない。
  assert.equal(dropOrdinaryPicks(picks, "broken").length, 5);
  const instruction = buildBuzzwordOrdinaryInstruction([{ display: "超かぐ", excerpt: "超かぐ観たい" }, { display: "多々" }], true);
  assert.match(instruction, /1\. 超かぐ（使われ方：超かぐ観たい）\n2\. 多々/);
  assert.match(instruction, /国語辞典/);
});

test("受賞した言葉そのものの記号や数字は、選評の検査でリンクや回数とみなさない", () => {
  const comment = "「#月曜日撲滅委員会」は、月曜日の朝をみんなで乗り切るための、あなたが作ったタグだね。週の始まりのあいさつに添えられてたよ。憂うつな日を笑いに変える名前のセンスで選んだよ！";
  assert.equal(buzzwordCommentProblem(comment, true), "link");
  assert.equal(buzzwordCommentProblem(comment, true, "#月曜日撲滅委員会"), undefined);
  const numbered = "「まさかの名鉄100」は、思いがけず出会った電車にびっくりしたときの言い方だね。撮影に出かけた日の投稿で使われてたよ。驚きと喜びがそのまま詰まった響きで選んだよ！";
  assert.equal(buzzwordCommentProblem(numbered, true, "まさかの名鉄100"), undefined);
});

test("ハッシュタグは並びのいちばん上の1つだけにする", () => {
  const candidates = ["#川柳", "#今日の3ds", "ぬか床"].map((term) => ({ term, excerpts: [`${term} よかった`], months: [1], rarity: "only" as const }));
  const ratings = [
    { number: 1, kind: "口ぐせ", fun: 5, display: "#川柳" },
    { number: 2, kind: "口ぐせ", fun: 5, display: "#今日の3ds" },
    { number: 3, kind: "ニッチ", fun: 4, display: "ぬか床" },
  ];
  assert.deepEqual(picksFromRatings(ratings, candidates).map((p) => p.display), ["#川柳", "ぬか床"]);
});

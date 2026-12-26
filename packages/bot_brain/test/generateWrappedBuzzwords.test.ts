import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { resetAiRouteCache } from "@bsky-affirmative-bot/shared-configs";
import type { BuzzwordCandidate } from "@bsky-affirmative-bot/shared-configs";
import {
  BUZZWORD_MIN_FUN,
  buildBuzzwordCommentInstruction,
  buildBuzzwordCommentMaterial,
  buildBuzzwordExtractInstruction,
  buildBuzzwordExtractMaterial,
  buildBuzzwordFinalInstruction,
  buildBuzzwordRateInstruction,
  buildBuzzwordRateMaterial,
  buzzwordCommentProblem,
  generateWrappedBuzzwords,
  orderByFinalPick,
  rankBuzzwordCandidates,
} from "../src/ai/generateWrappedBuzzwords.js";

const candidate = (term: string, posts = 1, extra: Partial<BuzzwordCandidate> = {}): BuzzwordCandidate => ({
  term,
  excerpts: [`今日も${term}だった`],
  months: [3, 4],
  posts,
  kinds: [],
  ...extra,
});

const input = {
  japanese: true,
  candidates: [candidate("カレー", 5, { excerpts: ["休みの日にカレー作った！"] }), candidate("散歩")],
};

test("拾う段階：投稿に書かれているとおりの形で、その人らしい言い回しを拾わせる（SEASON-25）", () => {
  const instruction = buildBuzzwordExtractInstruction(true);
  assert.match(instruction, /投稿に書かれているとおりの形/);
  assert.match(instruction, /カセットフーフー/);
  assert.match(instruction, /1回しか出てこなくても、面白ければ拾ってよい/);
  assert.match(instruction, /Nagi・botたん/);
  assert.match(instruction, /センシティブな言葉（性的な言葉/);
  assert.equal(instruction.includes("英語のまま"), false);
  assert.match(buildBuzzwordExtractInstruction(false), /英語のまま拾う/);
  const material = buildBuzzwordExtractMaterial({ month: 6, posts: [{ text: "おはしゅけ", month: 6 }, { text: "いつメン集合", month: 6 }] });
  assert.equal(material, "# 6月の投稿（2件）\n1. おはしゅけ\n2. いつメン集合");
});

test("選考：面白さをいちばん大事にし、普通の言葉には低い点をつけさせる", () => {
  const instruction = buildBuzzwordRateInstruction(true);
  assert.match(instruction, /面白さをいちばん大事にする/);
  assert.match(instruction, /国民総ドーパミンドバドバ時代/);
  assert.match(instruction, /1：辞書どおりの普通の言葉[\s\S]*ドはまり/);
  assert.match(instruction, /1回しか出てこない言葉でも、面白ければ高い点/);
  assert.match(instruction, /すべての候補について/);
  const material = buildBuzzwordRateMaterial([candidate("おはしゅけ", 3, { kinds: ["あいさつ"] }), candidate("ポンコツ")], 40);
  assert.match(material, /41\. おはしゅけ（あいさつ） ｜ 今日もおはしゅけだった/);
  assert.match(material, /42\. ポンコツ ｜/);
});

test("面白さの高い順に並べ、同じ面白さなら出てくる投稿の多い順にする", () => {
  const candidates = [candidate("ドはまり", 20), candidate("おはしゅけ", 2), candidate("カセットフーフー", 1), candidate("いつメン", 5)];
  const ranked = rankBuzzwordCandidates(candidates, [
    { number: 1, fun: 2, ordinary: true },
    { number: 2, fun: 4, ordinary: false },
    { number: 3, fun: 5, ordinary: false },
    { number: 4, fun: 4, ordinary: false },
  ]);
  assert.deepEqual(
    ranked.map((c) => c.term),
    ["カセットフーフー", "いつメン", "おはしゅけ"],
  );
});

test("面白さが足りない言葉と普通の言葉は外す。顔文字・ハッシュタグは普通の言葉と答えられても残す", () => {
  const candidates = [candidate("多々"), candidate("にぎやか"), candidate("(^o^)"), candidate("#月曜日撲滅委員会"), candidate("ポンコツ")];
  const ranked = rankBuzzwordCandidates(candidates, [
    { number: 1, fun: 4, ordinary: true },
    { number: 2, fun: BUZZWORD_MIN_FUN - 1, ordinary: false },
    { number: 3, fun: 4, ordinary: true },
    { number: 4, fun: 4, ordinary: true },
    { number: 5, fun: 3, ordinary: false },
  ]);
  assert.deepEqual(
    ranked.map((c) => c.term),
    ["(^o^)", "#月曜日撲滅委員会", "ポンコツ"],
  );
});

test("片方がもう片方を含む言葉は、上に来たほうだけ残す", () => {
  const candidates = [candidate("ぞい", 8), candidate("がんばるぞい", 3), candidate("ポンコツ")];
  const ranked = rankBuzzwordCandidates(candidates, [
    { number: 1, fun: 4, ordinary: false },
    { number: 2, fun: 5, ordinary: false },
    { number: 3, fun: 4, ordinary: false },
  ]);
  assert.deepEqual(
    ranked.map((c) => c.term),
    ["がんばるぞい", "ポンコツ"],
  );
});

test("壊れた評価（範囲外の番号・重複・数字でない点数）は無視する", () => {
  const candidates = [candidate("おはしゅけ"), candidate("ポンコツ")];
  assert.deepEqual(rankBuzzwordCandidates(candidates, "broken"), []);
  const ranked = rankBuzzwordCandidates(candidates, [
    { number: 0, fun: 5 },
    { number: 3, fun: 5 },
    { number: 2, fun: "x" },
    { number: 1, fun: 4 },
    { number: 1, fun: 1 },
  ]);
  assert.deepEqual(
    ranked.map((c) => c.term),
    ["おはしゅけ"],
  );
});

test("決選：点数の上位から、自分で作った言い回しを引用や叫びより上にして選ばせる", () => {
  const instruction = buildBuzzwordFinalInstruction(true);
  assert.match(instruction, /いちばん大事なのは\*\*面白さ\*\*/);
  assert.match(instruction, /作品のセリフをそのまま引用したもの/);
  assert.match(instruction, /先頭が大賞/);
  assert.match(instruction, /性的な言葉[\s\S]*order に入れない/);
});

test("決選の答えで並べ直し、決選に回したのに答えに無い言葉は捨てる", () => {
  const ranked = ["おはしゅけ", "ポンコツ", "いつメン", "カセットフーフー"].map((t) => candidate(t));
  assert.deepEqual(
    orderByFinalPick(ranked, [4, 2, 4, 0, 99, "x"]).map((c) => c.term),
    ["カセットフーフー", "ポンコツ"],
  );
  // 決選に回さなかった21語目以降は、次点として後ろに続ける。
  const many = Array.from({ length: 22 }, (_, i) => candidate(`言葉${i + 1}`));
  assert.deepEqual(
    orderByFinalPick(many, [3]).map((c) => c.term),
    ["言葉3", "言葉21", "言葉22"],
  );
  assert.deepEqual(
    orderByFinalPick(ranked, "broken").map((c) => c.term),
    ["おはしゅけ", "ポンコツ", "いつメン", "カセットフーフー"],
  );
});

test("材料の投稿が無ければ LLM を呼ばずに空配列を返す", async () => {
  assert.deepEqual(await generateWrappedBuzzwords({ japanese: true, posts: [] }), []);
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
  assert.match(buildBuzzwordCommentMaterial(input.candidates[0]), /出てきた月: 3月・4月）\n- 休みの日にカレー作った！/);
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

test("botたん自身やサービスの名前に触れた選評は通さない", () => {
  assert.equal(
    buzzwordCommentProblem("「カップ焼きそば現象」は、全肯定botたん自身が感じている不思議な現象のことだね。自分の言葉で表現していたのが面白いよ。センスが光ってるから選んだよ！", true),
    "self",
  );
});

test("ネガティブな場面や比較に触れた一言は通さない", () => {
  assert.equal(buzzwordCommentProblem("仕事の憂鬱を吹き飛ばしたいときに使ってたんだね、えらいよ！", true), "negative");
  assert.equal(buzzwordCommentProblem("自分の作品と比べながら、新しいのを買うときに使ってたね！", true), "negative");
  assert.equal(buzzwordCommentProblem("「カレー」は休日のごちそうだよ。ご機嫌な休日にカレーを作るとき、いつもこの言葉だったね！あなたの週末の顔として選んだよ。", true), undefined);
});

test("受賞した言葉そのものの記号や数字は、選評の検査でリンクや回数とみなさない", () => {
  const comment = "「#月曜日撲滅委員会」は、月曜日の朝をみんなで乗り切るための、あなたが作ったタグだね。週の始まりのあいさつに添えられてたよ。憂うつな日を笑いに変える名前のセンスで選んだよ！";
  assert.equal(buzzwordCommentProblem(comment, true), "link");
  assert.equal(buzzwordCommentProblem(comment, true, "#月曜日撲滅委員会"), undefined);
  const numbered = "「まさかの名鉄100」は、思いがけず出会った電車にびっくりしたときの言い方だね。撮影に出かけた日の投稿で使われてたよ。驚きと喜びがそのまま詰まった響きで選んだよ！";
  assert.equal(buzzwordCommentProblem(numbered, true, "まさかの名鉄100"), undefined);
});

/**
 * 拾う・選ぶ・書くの各段階を、応答の形（format の欄）で見分けて答える偽の Ollama。fetch ごと差し替え、
 * 開発機の Ollama へは送らない。渡されたプロンプトは prompts に残す（uri を読ませていないことを確かめるため）。
 */
async function runWithFakeModel(posts: Array<{ text: string; month: number; uri?: string }>, expressions: string[]) {
  const env: Record<string, string> = {
    AI_TEXT_PROVIDER: "ollama", OLLAMA_MODEL: "test", OLLAMA_BASE_URL: "http://ollama.test/v1", AI_GROUNDING_PROVIDER: "off",
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  resetAiRouteCache();
  const prompts: string[] = [];
  const reply = (body: unknown) => new Response(JSON.stringify({ model: "test", message: { content: JSON.stringify(body) } }), { status: 200 });
  const fetchMock = mock.method(globalThis, "fetch", async (url: any, init: any) => {
    assert.match(String(url), /^http:\/\/ollama\.test\//);
    const body = JSON.parse(init.body);
    prompts.push(JSON.stringify(body.messages));
    const keys = Object.keys(body.format?.properties ?? {});
    if (keys.includes("expressions")) return reply({ expressions: expressions.map((expression) => ({ expression, kind: "口ぐせ" })) });
    if (keys.includes("ratings")) return reply({ ratings: expressions.map((_, i) => ({ number: i + 1, fun: 5 - i, ordinary: false })) });
    if (keys.includes("order")) return reply({ order: expressions.map((_, i) => i + 1) });
    return reply({
      comment: "あなたが寒い朝に湯気を見ながら言っていた、ふんわりした言い回しだね。ほっとする響きがそのまま詰まっていて、思わず笑顔になる言葉として選んだよ！",
    });
  });
  try {
    return { awards: await generateWrappedBuzzwords({ japanese: true, posts }), prompts };
  } finally {
    fetchMock.mock.restore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetAiRouteCache();
  }
}

test("受賞した言葉に、その言葉が出てくるいちばん古い材料の投稿を代表ポストとして付ける。uri は LLM に読ませない", async () => {
  const uri = (rkey: string) => `at://did:plc:alice/com.suibari.nagi.post/${rkey}`;
  const { awards, prompts } = await runWithFakeModel(
    [
      { text: "朝からカセットフーフーした", month: 2, uri: uri("a") },
      { text: "ぽかぽかタイム始まった", month: 3, uri: uri("b") },
      { text: "またカセットフーフー", month: 5, uri: uri("c") },
      { text: "ぽかぽかタイム延長", month: 6, uri: uri("d") },
    ],
    ["カセットフーフー", "ぽかぽかタイム"],
  );
  assert.deepEqual(
    awards.map(({ term, postUri }) => ({ term, postUri })),
    [
      { term: "カセットフーフー", postUri: uri("a") },
      { term: "ぽかぽかタイム", postUri: uri("b") },
    ],
  );
  assert.ok(prompts.length > 0);
  assert.ok(prompts.every((p) => !p.includes("at://")));
});

test("uri を持たない材料（代表ポストを持つ前に固定した review_input）からは postUri を付けない", async () => {
  const { awards } = await runWithFakeModel(
    [
      { text: "朝からカセットフーフーした", month: 2 },
      { text: "またカセットフーフー", month: 5 },
    ],
    ["カセットフーフー"],
  );
  assert.equal(awards.length, 1);
  assert.equal(awards[0].term, "カセットフーフー");
  assert.equal("postUri" in awards[0], false);
});

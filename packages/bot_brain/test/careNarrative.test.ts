import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { readFileSync } from "node:fs";
import { resetAiRouteCache } from "@bsky-affirmative-bot/shared-configs";
import {
  careNarrativeCorrection,
  dropNarrativeCareRisks,
  findNarrativeCareRisks,
  isSeriousCare,
} from "../src/ai/careGuard.js";
import { careNarrativeRules, careOmittedRule } from "../src/ai/careRules.js";
import {
  buildAnniversaryPrompt,
  generateAnniversary,
  pickLastYearPost,
} from "../src/ai/generateAnniversary.js";
import { buildOmikujiPrompt, generateOmikuji } from "../src/ai/generateOmikuji.js";
import { buildRecapPrompt, generateRecapResult, withoutCarePosts } from "../src/ai/generateRecapResult.js";
import {
  buildWrappedReviewInstruction,
  generateWrappedReview,
  withoutSeriousExcerpts,
  type WrappedReviewInput,
} from "../src/ai/generateWrappedReview.js";

// 例文はすべて合成。実在の利用者の投稿を写さないこと。

/** [文章, 当たるパターン] */
const DETECTED: [string, string][] = [
  ["5月はつらい時期だったね。でも、それを乗り越えたみなとは最高だよ！", "ja-overcame"],
  ["しんどい日々を乗り切ったんだね。", "ja-overcame"],
  ["病気と向き合いながら、本当によく頑張ったね。", "ja-effort"],
  ["つらい日もあったけど、そのぶん強くなったよね。", "ja-effort"],
  ["苦しい時間もあったね。きっとよくなるよ！", "ja-recover"],
  ["入院の日々だったね。必ず元気になれるよ。", "ja-recover"],
  ["治療が続いてるんだね。みなとが早く楽になれたらいいな。", "ja-raku"],
  ["You went through a hard time. You overcame it all!", "en-overcame"],
  ["Your strength through that illness was amazing.", "en-effort"],
  ["Those were painful days. You will get better soon.", "en-recover"],
  // 改行や段落をまたいでも、隣の文は隣の文。
  ["しんどい日もあったね。\nそれを乗り越えたのがすごいよ。", "ja-overcame"],
  ["しんどい日もあったね。\n\nそれを乗り越えたのがすごいよ。", "ja-overcame"],
  ["Those were painful days.\n\nYou overcame them all!", "en-overcame"],
];

const NOT_DETECTED: string[] = [
  "資格試験の勉強、本当によく頑張ったね！合格おめでとう！",
  "難しいボスを乗り越えたときの投稿、うれしさがあふれてたよ。",
  "しんどい日もあったね。",
  "しんどい日もあったね。無理に元気を出さなくていいからね。",
  // 隣の文につらい話があっても、「頑張った」が別の出来事ならそのまま。
  "しんどい日もあったね。ベースの練習、いっぱい頑張ってたね！",
  "辛いカレーに挑戦して、完食まで頑張ったね！",
  "つらい日もあったね。痛みが和らぐ時間が増えますように。",
  // 離れた文のつらい話は、文脈にしない。
  "5月はしんどい日もあったね。夏は川沿いを歩いたんだね。秋はマフラーを編んでたよね。難しい模様も克服してた！",
  "You worked hard on the garden and the tomatoes were wonderful!",
  "There were hard days too. The jasmine tea sounded lovely.",
];

test("つらい話と総括・約束が同じ文か隣の文にあるときだけ検出する", () => {
  for (const [text, id] of DETECTED) {
    assert.ok(findNarrativeCareRisks(text).includes(id), `${text} -> ${findNarrativeCareRisks(text)}`);
  }
  for (const text of NOT_DETECTED) assert.deepEqual(findNarrativeCareRisks(text), [], text);
});

test("当たった文だけを除き、ほかの文と段落の切れ目は残す", () => {
  assert.equal(
    dropNarrativeCareRisks("春は編み物をしたね。\n\nつらい時期をよく頑張ったね。家の布団が気持ちよさそうだった。\n\n来年もよろしくね！"),
    "春は編み物をしたね。\n\n家の布団が気持ちよさそうだった。\n\n来年もよろしくね！",
  );
  assert.equal(dropNarrativeCareRisks("春は編み物をしたね。\n\nつらい時期を乗り越えたね。\n\nまたね！"), "春は編み物をしたね。\n\nまたね！");
  assert.equal(dropNarrativeCareRisks("つらい時期を乗り越えたね。"), "");
  const plain = "たのしい一年だったね！✨ 「またね」って言えるの、うれしいな。\nv1.5も出たよ. Bye!";
  assert.equal(dropNarrativeCareRisks(plain), plain);
});

test("書き直しの指示と正本の文面は、それ自体が普通の日の文章を沈ませない断りを持つ", () => {
  assert.match(careNarrativeRules(true), /いつもどおり明るく書くこと/);
  assert.match(careNarrativeRules(false), /as brightly as usual/);
  assert.ok(careNarrativeRules(true, ["この経路の決まり"]).includes("- この経路の決まり"));
});

const wrapped = (japanese: boolean): WrappedReviewInput => ({
  displayName: "みなと", year: 2026, japanese, brief: false, peakTime: "夜11時ごろ",
  words: ["編み物"], emojis: ["🧶"],
  months: [{ month: "2026-05", excerpts: ["入院することになった", "編み物をはじめた"] }],
});
const info = (langStr: string): any => ({
  follower: { did: "did:plc:test", handle: "t.example", displayName: "みなと" },
  langStr,
  anniversary: [{ id: "christmas", names: { ja: "クリスマス", en: "Christmas" } }],
  lastYearPosts: ["うつがひどくて動けない"],
  posts: ["通院の日", "本を借りた"],
  topWords: ["通院", "本"],
  postOnMonth: [["うつがひどくて動けない", "本を借りた"], ["猫と昼寝"]],
});
const DRAW = { title: "波動が高まる大吉", items: ["願望：願い事が叶うかどうか"] };

/** 正本の各行（経路ごとの行と締めの断りを除く）が、日英のどちらのプロンプトにも入っていること。 */
const PROMPTS: Record<string, (japanese: boolean) => string> = {
  wrapped: (ja) => buildWrappedReviewInstruction(wrapped(ja)),
  anniversary: (ja) => buildAnniversaryPrompt(info(ja ? "日本語" : "English")),
  omikuji: (ja) => buildOmikujiPrompt(info(ja ? "日本語" : "English"), DRAW),
  recap: (ja) => buildRecapPrompt(info(ja ? "日本語" : "English")),
};
for (const [route, build] of Object.entries(PROMPTS)) {
  test(`${route}: 日英のプロンプトに正本のルールが入っている`, () => {
    for (const japanese of [true, false]) {
      const prompt = build(japanese);
      for (const line of careNarrativeRules(japanese).split("\n")) assert.ok(prompt.includes(line), `${route} ${japanese}: ${line}`);
      assert.ok(!prompt.includes(careNarrativeCorrection(japanese)));
    }
  });
}

test("ねぎらいは無条件ではなく、つらい投稿なら触れない", () => {
  for (const build of [PROMPTS.anniversary, PROMPTS.omikuji]) {
    assert.match(build(true), /つらい話のときはポストの内容に触れず/);
    assert.match(build(false), /If it is about something painful, do not mention the post/);
  }
});

test("ルールは利用者の投稿より前に置く", () => {
  for (const [route, build] of Object.entries(PROMPTS)) {
    if (route === "wrapped") continue; // 指示は systemInstruction、投稿は contents
    const prompt = build(true);
    assert.ok(prompt.indexOf("## 本人のつらい話の扱い") < prompt.lastIndexOf(route === "omikuji" ? "うつがひどくて" : "本を借りた"), route);
  }
});

test("お祝いに引用する1年前の投稿は、返信でないものを優先し、つらい話は選ばない", () => {
  const record = (post: { text: string; reply?: unknown }) => post;
  const pain = { text: "手術がこわい" };
  const reply = { text: "いいね！", reply: {} };
  const fun = { text: "ケーキ焼いた" };
  assert.equal(pickLastYearPost([pain, reply, fun], record), fun);
  assert.equal(pickLastYearPost([pain, reply], record), reply);
  assert.equal(pickLastYearPost([pain], record), undefined);
  assert.equal(pickLastYearPost([], record), undefined);
});

test("深刻な話の判定は、軽い痛みやふつうの愚痴を拾わない", () => {
  for (const text of ["入院することになった", "母が亡くなった", "もう消えてしまいたい", "Back in the hospital again", "Grief comes in waves"])
    assert.ok(isSeriousCare(text), text);
  for (const text of ["ベースを買った！指が痛いけど楽しい", "仕事が限界", "My feet hurt after the hike", "システム障害で終電"])
    assert.ok(!isSeriousCare(text), text);
});

test("1年のまとめと総評は、深刻な話を材料から外し、外したことだけを伝える", () => {
  const cleaned = withoutCarePosts(info("日本語"), isSeriousCare);
  assert.deepEqual(cleaned.postOnMonth, [["本を借りた"], ["猫と昼寝"]]);
  assert.deepEqual(cleaned.topWords, ["本"]);

  const input: WrappedReviewInput = {
    ...wrapped(true), words: ["介護", "編み物"],
    months: [
      { month: "2026-03", excerpts: ["母が亡くなった"] },
      { month: "2026-05", excerpts: ["入院することになった", "編み物をはじめた", "指が痛いけど楽しい", "お茶をいれた"] },
    ],
  };
  const review = withoutSeriousExcerpts(input);
  assert.deepEqual(review.words, ["編み物"]);
  assert.deepEqual(review.months.map(({ month, excerpts }) => [month, excerpts.length]), [["2026-05", 3]]);
  assert.equal(review.brief, false);
  // 材料がほとんど残らないときは、推測で埋めさせずに短くする。
  assert.equal(withoutSeriousExcerpts(wrapped(true)).brief, true);
  for (const japanese of [true, false]) {
    assert.ok(buildWrappedReviewInstruction({ ...review, japanese }).includes(careOmittedRule(japanese)));
    assert.ok(!buildWrappedReviewInstruction(wrapped(japanese)).includes(careOmittedRule(japanese)));
  }
  // つらい話が無ければ、何も変えない。
  const plain = { ...input, words: [], months: [{ month: "2026-05", excerpts: ["編み物をはじめた"] }] };
  assert.equal(withoutSeriousExcerpts(plain), plain);
});

const GOOD = "春は編み物をしたね。\n来年もいっしょに過ごそうね！";
const BAD = "つらい時期を乗り越えたね。\n来年もいっしょに過ごそうね！";

async function withReplies(replies: (string | Error)[], run: () => Promise<string>) {
  const env: Record<string, string> = {
    AI_TEXT_PROVIDER: "ollama", OLLAMA_MODEL: "test", OLLAMA_BASE_URL: "http://ollama.test/v1", AI_GROUNDING_PROVIDER: "off",
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  resetAiRouteCache();
  const prompts: string[] = [];
  const logs: string[] = [];
  const warn = mock.method(console, "warn", (...args: unknown[]) => { logs.push(args.join(" ")); });
  const fetchMock = mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    const reply = replies[prompts.length];
    prompts.push(JSON.parse(init.body).messages.map((message: any) => message.content).join("\n"));
    if (reply === undefined) throw new Error("生成の回数が多すぎる");
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify({ model: "test", message: { content: reply } }), { status: 200 });
  });
  try {
    return { result: await run(), prompts, logs: logs.filter((line) => line.includes("[CARE_GUARD]")) };
  } finally {
    fetchMock.mock.restore();
    warn.mock.restore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetAiRouteCache();
  }
}

const GENERATORS: Record<string, () => Promise<string>> = {
  wrapped: () => generateWrappedReview(wrapped(true)),
  anniversary: () => generateAnniversary(info("日本語")),
  omikuji: () => generateOmikuji(info("日本語")),
  recap: () => generateRecapResult(info("日本語")),
};
for (const [route, run] of Object.entries(GENERATORS)) {
  test(`${route}: 問題なければ1回、当たれば1回だけ書き直し、残れば該当の文だけ除く`, async () => {
    const ok = await withReplies([GOOD], run);
    assert.equal(ok.result, GOOD);
    assert.equal(ok.logs.length, 0);

    const fixed = await withReplies([BAD, GOOD], run);
    assert.equal(fixed.result, GOOD);
    assert.equal(fixed.prompts.length, 2);
    assert.ok(fixed.prompts[1].includes(careNarrativeCorrection(true)));
    assert.match(fixed.logs[0], new RegExp(`route=${route} lang=ja patterns=ja-overcame outcome=regenerated`));
    // 総評と1年のまとめは最初から、記念日とおみくじは書き直しで、つらい投稿を材料に残さない。
    if (route !== "wrapped") {
      assert.equal(fixed.prompts[0].includes("うつがひどくて動けない"), route !== "recap");
      assert.ok(!fixed.prompts[1].includes("うつがひどくて動けない"));
    }

    const dropped = await withReplies([BAD, BAD], run);
    assert.equal(dropped.result, "来年もいっしょに過ごそうね！");
    assert.equal(dropped.prompts.length, 2);
    assert.match(dropped.logs[0], /outcome=dropped remaining=ja-overcame/);
    assert.ok(!dropped.logs[0].includes("つらい") && !dropped.logs[0].includes("did:"));

    // 書き直しの失敗や空の応答でも、最初の下書きをそのまま出さない。
    for (const second of [new Error("down"), ""]) {
      const failed = await withReplies([BAD, second], run);
      assert.equal(failed.result, "来年もいっしょに過ごそうね！");
    }

    // 全部の文が当たっても、空の本文にはしない。
    const empty = await withReplies(["つらい時期を乗り越えたね。", "つらい時期を乗り越えたね。"], run);
    assert.ok(empty.result.trim());
    assert.deepEqual(findNarrativeCareRisks(empty.result), []);
  });
}

test("おみくじは書き直しても引き直さない", async () => {
  const { prompts } = await withReplies([BAD, GOOD], GENERATORS.omikuji);
  const draw = (prompt: string) => /おみくじの内容\(タイトル\): .*/.exec(prompt)?.[0];
  assert.ok(draw(prompts[0]));
  assert.equal(draw(prompts[0]), draw(prompts[1]));
});

test("negative の定型文に、回復の約束と、つらさを済んだことにする言い方が無い", () => {
  const words = (name: string): string[] =>
    JSON.parse(readFileSync(new URL(`../../shared-configs/src/json/${name}`, import.meta.url), "utf8"));
  const PROMISE =
    /よくなる|良くなる|治る|きっと大丈夫|問題ない|うまくいく|どうにかなる|なんとかなる|未来は明るい|時期だった|乗り(?:越|こ)え|\bwill (?:be (?:ok|fine|alright)|get better|heal|pass)\b|\bmust(?:'ve| have) been\b/i;
  for (const file of ["affirmativeword_negative.json", "affirmativeword_negative_en.json"]) {
    const list = words(file);
    assert.ok(list.length >= 20);
    assert.equal(new Set(list).size, list.length);
    for (const word of list) assert.doesNotMatch(word, PROMISE, file);
  }
});

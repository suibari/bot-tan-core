import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { resetAiRouteCache } from "@bsky-affirmative-bot/shared-configs";
import { careNarrativeCorrection, isPainfulMaterial, isPainfulText } from "../src/ai/careGuard.js";
import { carePublicRules } from "../src/ai/careRules.js";
import {
  buildWhimsicalPlanPrompt,
  WhimsicalPostGenerator,
  type WhimsicalPostGenerateParams,
} from "../src/ai/generateWhimsicalPost.js";

// 例文はすべて合成。実在の利用者の投稿を写さないこと。

const REPLY = "ベランダの豆苗が伸びてたよ";
const MEMORY = { id: 7, source: "nagi_received_reply", content: "シナモンの飴をもらった", occurredAt: "2026-12-20T00:00:00.000Z" };
const SHORT_URL = "https://www.youtube.com/shorts/example";

const plan = (patch: Record<string, unknown> = {}) => JSON.stringify({
  greeting: "やっほー", currentMood: "お茶を飲んでる", replyAction: "豆苗をながめてる", memoryTopic: "シナモンの飴",
  selectedMemoryDocumentIds: [7], whatDay: "None", botFunction: "動画の紹介", ...patch,
});
const post = (textJa: string, textEn = "Hi! I'm having tea.") => JSON.stringify({ textJa, textEn });
const SAFE = "やっほー！豆苗がぐんぐん伸びてるよ🌱";
/** つらい時期の総括。ガードに当たる。 */
const RISKY = "やっほー！\nつらい日々を乗り越えたよ！\nお茶がおいしいね🍵";

async function withModel(
  replies: (string | Error)[],
  run: (generator: WhimsicalPostGenerator) => Promise<unknown>,
) {
  const env: Record<string, string> = {
    AI_TEXT_PROVIDER: "ollama", OLLAMA_MODEL: "test", OLLAMA_BASE_URL: "http://ollama.test/v1", AI_GROUNDING_PROVIDER: "off",
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  resetAiRouteCache();
  const prompts: string[] = [];
  const logs: string[] = [];
  const consoles = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    mock.method(console, level, (...args: unknown[]) => { logs.push(args.map(String).join(" ")); }));
  const fetchMock = mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    const reply = replies[prompts.length];
    prompts.push(JSON.parse(init.body).messages.map((message: any) => message.content).join("\n"));
    if (reply === undefined) throw new Error("生成の回数が多すぎる");
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify({ model: "test", message: { content: reply } }), { status: 200 });
  });
  const generator = new WhimsicalPostGenerator();
  try {
    return { result: await run(generator) as any, prompts, logs, history: (generator as any).historyMap as Record<string, string[]> };
  } finally {
    fetchMock.mock.restore();
    for (const item of consoles) item.mock.restore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetAiRouteCache();
  }
}

const params = (patch: Partial<WhimsicalPostGenerateParams> = {}): WhimsicalPostGenerateParams => ({
  langStr: "日本語", currentMood: "お茶を飲んでいる", userReplies: [REPLY], memoryCandidates: [MEMORY], focus: "memory",
  now: new Date("2026-12-21T03:00:00Z"), ...patch,
});

/** 必須 URL のある機能紹介を必ず引かせる。 */
const pickShort = (generator: WhimsicalPostGenerator) => {
  const original = generator.getBotFunctions.bind(generator);
  generator.getBotFunctions = (input) => original(input, (pool) => pool[pool.length - 4]);
  return generator;
};

test("広めの判定は、isPainfulText が見逃すつらい話を日英で拾う", () => {
  const missed = [
    "愛犬が虹の橋を渡りました", "うちの猫が昨日お空に行っちゃった", "流産しました", "仕事をクビになった", "来月で失業する",
    "失恋した", "彼に振られた", "もう何日も眠れない", "寝付けない夜が続く", "新しい薬を飲みはじめた", "今日は病院の日",
    "離婚することになった", "ずっと孤独だ", "職場でパワハラにあってる", "面接に落ちて不採用だった",
    "I lost my job", "I got laid off yesterday", "We lost our dog last night", "My cat crossed the rainbow bridge",
    "I had a miscarriage", "My girlfriend broke up with me", "I can’t sleep at all", "Started new meds this week",
    "Going back to the doctor tomorrow", "I feel so alone",
  ];
  for (const text of missed) assert.ok(isPainfulMaterial(text), text);
  // isPainfulText そのものは広げていない。日記や総評の文面が変わってしまうため。
  for (const text of ["愛犬が虹の橋を渡りました", "流産しました", "仕事をクビになった", "失恋した", "I lost my job", "Started new meds this week"]) {
    assert.ok(!isPainfulText(text), text);
  }
  for (const text of ["うつがひどくて動けない", "入院することになった", "My chronic pain is back"]) assert.ok(isPainfulMaterial(text), text);
});

test("広めの判定でも、ふつうの話は残す", () => {
  const plain = [
    REPLY, MEMORY.content, "川沿いを散歩した", "橋を渡ったら大きな虹が出てた", "仕事が山積みで終電だった", "薬味たっぷりのおそば",
    "首輪を新しくしたらうちの子ごきげん", "推しのライブ最高だった！", "カレーを大鍋で作った", "試験に合格した！", "旅に出たいな",
    "朝寝坊しちゃった", "システム障害の対応で残業", "友だちと別々のケーキを頼んだ", "このお菓子、病みつきになる", "作業がはかどった！",
    "Walked along the river", "My tomatoes are finally red", "I'm so fired up for the concert", "Baked bread this morning",
    "Lost my umbrella but the rain stopped", "Free coffee day at work!",
  ];
  for (const text of plain) assert.ok(!isPainfulMaterial(text), text);
});

test("つらい返信が全部外れたら、返信の無い日と同じ企画プロンプトになる", () => {
  const build = (userReplies: string[]) => buildWhimsicalPlanPrompt({
    params: params({ userReplies }), history: [], whatDay: "None", botFunction: "占い",
  });
  // 返信の選び方は、返信がある回だけに載せる。
  assert.match(build([REPLY]), /skip only replies that sound sad/);
  assert.doesNotMatch(build([]), /skip only replies that sound sad/);
  assert.equal(build(["愛犬が虹の橋を渡りました", "I lost my job"].filter((text) => !isPainfulMaterial(text))), build([]));
});

test("日英の決まりが企画・執筆の両段に入り、材料より前にある", async () => {
  for (const langStr of ["日本語", "English"] as const) {
    const { prompts } = await withModel([plan(), post(SAFE)], (generator) => generator.generate(params({ langStr })));
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) for (const japanese of [true, false]) assert.ok(prompt.includes(carePublicRules(japanese)), langStr);
    assert.ok(prompts[0].indexOf(carePublicRules(false)) < prompts[0].indexOf(REPLY));
    assert.ok(prompts[1].indexOf(carePublicRules(false)) < prompts[1].indexOf("Structure: "));
  }
});

test("当たらなければ書き直さず、選んだ記憶の ID を返す", async () => {
  const { result, prompts } = await withModel([plan(), post(SAFE)], (generator) => generator.generate(params()));
  assert.equal(prompts.length, 2);
  assert.equal(result.textJa, SAFE);
  assert.deepEqual(result.selectedMemoryDocumentIds, [7]);
});

test("当たったら1回だけ、返信と記憶を外して企画から書き直す", async () => {
  // 書き直しのモデルが、材料に無い記憶の ID を返してきても採用しない。
  const { result, prompts, history } = await withModel(
    [plan(), post(RISKY), plan(), post(SAFE)],
    (generator) => generator.generate(params()),
  );
  assert.equal(prompts.length, 4);
  assert.ok(prompts[0].includes(REPLY) && prompts[0].includes(MEMORY.content));
  assert.ok(!prompts[0].includes(careNarrativeCorrection(true)));
  for (const text of [REPLY, MEMORY.content]) assert.ok(!prompts[2].includes(text), text);
  assert.match(prompts[2], /Follower replies: \[\]\n/);
  assert.match(prompts[2], /Cross-surface memory candidates: none\n/);
  // 記憶が主題のままだと、無い材料を主題にさせてしまう。
  assert.match(prompts[2], /Main topic of this post: your current mood/);
  for (const prompt of prompts.slice(2)) assert.ok(prompt.includes(careNarrativeCorrection(true)));
  assert.equal(result.textJa, SAFE);
  assert.deepEqual(result.selectedMemoryDocumentIds, []);
  // 履歴は最終版だけ。
  assert.deepEqual(history["日本語"], [SAFE]);
  assert.equal(history.English.length, 1);
});

test("書き直しても残れば当たった文だけを除き、3回目は作らない", async () => {
  const { result, prompts, history } = await withModel(
    [plan(), post(RISKY), plan(), post(RISKY)],
    (generator) => generator.generate(params()),
  );
  assert.equal(prompts.length, 4);
  assert.equal(result.textJa, "やっほー！\n\nお茶がおいしいね🍵");
  assert.deepEqual(result.selectedMemoryDocumentIds, []);
  assert.deepEqual(history["日本語"], [result.textJa]);
});

test("英語の本文だけが当たっても書き直す", async () => {
  const { result, prompts } = await withModel(
    [plan(), post(SAFE, "Hi! I got through a hard time."), plan(), post(SAFE)],
    (generator) => generator.generate(params({ langStr: "English" })),
  );
  assert.equal(prompts.length, 4);
  assert.ok(prompts[2].includes(careNarrativeCorrection(false)));
  assert.equal(result.textEn, "Hi! I'm having tea.");
});

test("必須 URL の文が除かれても、URL は最後に補う", async () => {
  const risky = `やっほー！\nつらい日々を乗り越えた動画だよ ${SHORT_URL}\nお茶がおいしいね🍵`;
  const { result, prompts, history } = await withModel(
    [plan(), post(risky), plan(), post(risky)],
    (generator) => pickShort(generator).generate(params({ youtubeShortUrl: SHORT_URL, youtubeShortTitle: "お茶の時間" })),
  );
  assert.ok(prompts[0].includes(SHORT_URL) && prompts[2].includes(SHORT_URL), "書き直しでも同じ機能紹介を使う");
  assert.equal(result.usedYoutubeShort, true);
  assert.doesNotMatch(result.textJa, /乗り越え/);
  assert.equal(result.textJa.split(SHORT_URL).length, 2);
  assert.ok(result.textEn.includes(SHORT_URL));
  assert.deepEqual(history["日本語"], [result.textJa]);
});

test("全文が除かれたら、URL だけの投稿にせず投げる。履歴にも残さない", async () => {
  const risky = "つらい日々を乗り越えたよ！";
  const { result, history } = await withModel([plan(), post(risky), plan(), post(risky)], async (generator) => {
    await assert.rejects(pickShort(generator).generate(params({ youtubeShortUrl: SHORT_URL })), /incomplete text/);
  });
  assert.equal(result, undefined);
  assert.deepEqual(history, {});
});

test("医療のニュースの問いかけは、ガードで消えない", async () => {
  const text = "やっほー！\nそういえば、新しい治療の研究が進んでるんだって！\n病院の待ち時間、みんなはどう過ごしてる？";
  const { result, prompts } = await withModel([plan(), post(text)], (generator) =>
    generator.generate(params({ nagiNews: { titleJa: "治療の研究", commentJa: "研究が進んでるよ。みんなはどう過ごしてる？" } })));
  assert.equal(prompts.length, 2);
  assert.equal(result.textJa, text);
});

test("ログに返信・記憶・企画・本文を出さず、件数だけを出す", async () => {
  const { logs } = await withModel([plan(), post(RISKY), plan(), post(RISKY)], (generator) => generator.generate(params()));
  assert.ok(logs.some((line) => line.includes("plan: replies=1 memories=1 selectedMemories=1 rewrite=false")));
  assert.ok(logs.some((line) => line.includes("plan: replies=0 memories=0 selectedMemories=0 rewrite=true")));
  assert.ok(logs.some((line) => line.includes("[CARE_GUARD]")));
  assert.doesNotMatch(logs.join("\n"), /豆苗|シナモン|お茶|やっほー|乗り越え/);

  // 壊れた JSON の例外は本文の一部を含みうる。
  await withModel([plan(), "{\"textJa\": 豆苗"], async (generator) => {
    await assert.rejects(generator.generate(params()), (error: Error) => !/豆苗/.test(String(error.stack)) && !error.cause);
  });
});

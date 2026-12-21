import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { resetAiRouteCache } from "@bsky-affirmative-bot/shared-configs";
import { ANALYSIS_CARE_FALLBACK } from "../src/ai/analysisMaterials.js";
import {
  careNarrativeCorrection,
  dropNarrativeCareParagraphs,
  findNarrativeCareRisks,
  isPainfulText,
} from "../src/ai/careGuard.js";
import { careNarrativeRules } from "../src/ai/careRules.js";
import { buildAnalyzePrompt, generateAnalyzeResult } from "../src/ai/generateAnalyzeResult.js";
import { buildCheerPrompt, generateCheerResult } from "../src/ai/generateCheerResult.js";
import { buildChronicleMonthInstruction, generateChronicleMonth } from "../src/ai/generateChronicleMonth.js";
import { buildGoodNightPrompt, generateGoodNight } from "../src/ai/generateGoodNight.js";
import { buildNagiAnalysisPrompt, generateNagiAnalysis } from "../src/ai/generateNagiAnalysis.js";
import { generateNagiRadioComments } from "../src/ai/generateNagiRadioComment.js";
import { generateRecommendedSong } from "../src/ai/generateRecommendedSong.js";
import { buildRoomWelcomePrompt, generateRoomWelcomeMessage } from "../src/ai/generateRoomWelcomeMessage.js";
import {
  buildUserDiaryPrompt,
  diaryCareBasis,
  parseUserDiaryResponse,
  userDiaryResponseSchema,
  type DiaryDraft,
  type GenerateUserDiaryOptions,
} from "../src/ai/generateUserDiary.js";
import { generateUserDiaryResilient } from "../src/ai/generateUserDiaryResilient.js";
import { buildZenkatsuCommentPrompt, generateZenkatsuComment } from "../src/ai/generateZenkatsuComment.js";
import { judgeCheerSubject } from "../src/ai/judgeCheerSubject.js";
import { buildMoodSongComment } from "../src/ai/moodSong.js";
import { selectNagiRadioPostContext } from "../src/ai/nagiRadioPostContext.js";
import { containsHealthInfo } from "../src/ai/validateTitle.js";

// 例文はすべて合成。実在の利用者の投稿を写さないこと。

const PAINFUL = "うつがひどくて動けない日が続いてる";
const PLAIN = "川沿いを散歩した";
const info = (langStr: string, posts = [PLAIN, PAINFUL]): any => ({
  follower: { did: "did:plc:test", handle: "test.example", displayName: "みなと" }, langStr, posts,
});

/** 正本の、どの経路でも変わらない部分（見出しと最初の決まり）。 */
const core = (japanese: boolean) => careNarrativeRules(japanese).split("\n").slice(0, 3).join("\n");

async function withModel<T>(replies: (string | Error)[], run: () => Promise<T>) {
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

const card: any = {
  nameJa: "洗濯物を干した者", nameEn: "One Who Hung the Laundry", rarity: "N", attribute: "光",
  raceJa: "日常", atk: 100, def: 100, textJa: "空の下に立つ。",
};
const zenkatsu = (note?: string): any => ({
  displayName: "みなと", themeJa: "雨の朝", themeEn: "A rainy morning", cards: [card], reading: ["1枚で決めた"], note,
});
const chronicle = (japanese = true): any => ({
  displayName: "みなと", month: "2026-10", japanese,
  diaries: [
    { date: "2026-10-03", text: "はじめて一曲を通して弾けた日だったね。拍手したくなったよ。" },
    { date: "2026-10-10", text: "入院の準備をした日だったね。荷物をゆっくり詰めていたよ。" },
  ],
});

test("各経路の日英プロンプトに正本の決まりが入り、利用者の投稿より前にある", () => {
  const cases: [string, string, boolean, string?][] = [
    ["nagi analysis", buildNagiAnalysisPrompt({ displayName: "みなと", posts: [PLAIN] }), true, PLAIN],
    ["analyze ja", buildAnalyzePrompt(info("日本語", [PLAIN])), true, PLAIN],
    ["analyze en", buildAnalyzePrompt(info("English", [PLAIN])), false, PLAIN],
    ["cheer", buildCheerPrompt(info("日本語", [PLAIN])), true, PLAIN],
    ["room", buildRoomWelcomePrompt("みなと", [PLAIN]), true, PLAIN],
    ["room anniversary", buildRoomWelcomePrompt("みなと", [PLAIN], { ja: "誕生日", en: "Birthday" }), true, PLAIN],
    ["zenkatsu", buildZenkatsuCommentPrompt(zenkatsu(PLAIN)), true, PLAIN],
    ["good night", buildGoodNightPrompt({ currentMood: "ねむい" }), true],
    ["chronicle", buildChronicleMonthInstruction(chronicle()), true],
    ["diary ja", buildUserDiaryPrompt(info("日本語", [PLAIN])), true, PLAIN],
    ["diary en", buildUserDiaryPrompt(info("English", [PLAIN])), false, PLAIN],
  ];
  for (const [name, prompt, japanese, post] of cases) {
    assert.ok(prompt.includes(core(japanese)), name);
    if (post) assert.ok(prompt.indexOf(core(japanese)) < prompt.lastIndexOf(post), name);
  }
  // 意図が無ければ、ゼンカツに「本人の話」は無い。
  assert.ok(!buildZenkatsuCommentPrompt(zenkatsu()).includes(core(true)));
});

test("健康情報の判定は、健康と関係のない語を拾わない", () => {
  for (const text of ["ADHDの特性と付き合いながら", "双極性障害のことを発信", "通院の合間に", "聴覚障害があり", "発達障害", "living with chronic pain", "#depression", "diagnosed with something rare", "健康のことや薬との付き合いも発信", "shares their health journey"])
    assert.ok(containsHealthInfo(text), text);
  for (const text of ["システム障害の対応が早い", "性格診断が好き", "ゲーム中毒ぎみ", "病みつきのカレー", "病院で働く看護師さん", "鬱陶しい梅雨", "毎日元気に散歩", "a true athlete", "loves the pain of leg day", "火薬の匂いが好き", "健康的な朝ごはん"])
    assert.ok(!containsHealthInfo(text), text);
});

// ---- 日記 ----

const diaryBody = () => {
  const paragraph = "今日は川沿いを歩いて、鳥を見つけたんだね。".repeat(10);
  return `${paragraph}\n\n${paragraph}`;
};
const careJson = (diary = diaryBody()) =>
  ({ diary, title_ja: "川辺の散歩人", title_en: "Riverside Walker", usedContextId: "none" });

test("つらい日は投稿の言葉か気分の採点で決まり、モデルには申告させない", () => {
  assert.equal(diaryCareBasis([PLAIN, PAINFUL]), "post");
  assert.equal(diaryCareBasis([PLAIN], -3), "mood");
  assert.equal(diaryCareBasis([PLAIN], -2), null);
  assert.equal(diaryCareBasis([PLAIN], null), null);
  assert.equal(diaryCareBasis(["システム障害の対応で終電"]), null);
});

test("つらい日はカオス無しで合格し、普通の日は必須のまま", () => {
  const text = JSON.stringify(careJson());
  assert.equal(parseUserDiaryResponse(text, undefined, "excerpt", true).chaosExcerpt, "");
  assert.throws(() => parseUserDiaryResponse(text, undefined, "excerpt"));

  const paragraphs = JSON.stringify({ ...careJson(), diary: undefined, paragraphs: diaryBody().split("\n\n").map((text) => ({ text })) });
  assert.ok(parseUserDiaryResponse(paragraphs, undefined, "paragraphFlags", true).diary);
  assert.throws(() => parseUserDiaryResponse(paragraphs, undefined, "paragraphFlags"));

  for (const format of ["excerpt", "paragraphFlags"] as const) {
    assert.doesNotMatch(JSON.stringify(userDiaryResponseSchema(undefined, format, true)), /chaosExcerpt|containsChaos/);
    assert.match(JSON.stringify(userDiaryResponseSchema(undefined, format)), /chaosExcerpt|containsChaos/);
  }
});

test("つらい日のプロンプトに、カオスと作品ネタの指示が残らない", () => {
  const mediaReference: any = {
    id: "m1", source: "test", kind: "game", titleJa: "架空の作品", titleEn: "架空の作品",
    hookJa: "竜と旅をする", hookEn: "Travel with a dragon", requiredTermsJa: ["竜"], requiredTermsEn: ["dragon"],
  };
  for (const [lang, chaos] of [["日本語", /カオス|chaos/i], ["English", /chaos/i]] as const) {
    for (const responseFormat of ["excerpt", "paragraphFlags"] as const) {
      const care = buildUserDiaryPrompt(info(lang), { responseFormat, mediaReference });
      assert.doesNotMatch(care, chaos, `${lang} ${responseFormat}`);
      assert.ok(!care.includes("架空の作品"));
      const normal = buildUserDiaryPrompt(info(lang, [PLAIN]), { responseFormat, mediaReference });
      assert.match(normal, chaos);
    }
  }
});

const draftOf = (diary: string): DiaryDraft =>
  ({ diary, title_ja: "川辺の散歩人", title_en: "Riverside Walker", chaosExcerpt: "" }) as DiaryDraft;
const RISKY_DIARY = "川沿いを歩いて、鳥を見つけたんだね。\n\nつらい時期を乗り越えたね。えらいよ。\n\n明日もここにいるよ。";

async function runDiary(posts: string[], drafts: (DiaryDraft | Error)[], lowestValence?: number) {
  const seen: GenerateUserDiaryOptions[] = [];
  const lines: string[] = [];
  const log = mock.method(console, "info", (...args: unknown[]) => { lines.push(args.join(" ")); });
  const warn = mock.method(console, "warn", (...args: unknown[]) => { lines.push(args.join(" ")); });
  try {
    const result = await generateUserDiaryResilient(info("日本語", posts), {
      label: "[TEST]", surface: "nagi", lowestValence, sleep: async () => {},
      generateDraft: async (_user, options) => {
        seen.push(options);
        const next = drafts[Math.min(seen.length, drafts.length) - 1];
        if (next instanceof Error) throw next;
        return next;
      },
    });
    return { result, seen, lines };
  } finally {
    log.mock.restore();
    warn.mock.restore();
  }
}

test("つらい日の日記は、当たれば既存の再試行で書き直し、最後は段落を除いて出す", async () => {
  const fixed = await runDiary([PAINFUL], [draftOf(RISKY_DIARY), draftOf("川沿いを歩いたんだね。")]);
  assert.equal(fixed.result.diary, "川沿いを歩いたんだね。");
  assert.deepEqual(fixed.seen.map((options) => [options.careDay, options.careCorrection ?? false]), [[true, false], [true, true]]);

  const dropped = await runDiary([PAINFUL], [draftOf(RISKY_DIARY)]);
  assert.equal(dropped.seen.length, 3);
  assert.equal(dropped.result.diary, "川沿いを歩いて、鳥を見つけたんだね。\n\n明日もここにいるよ。");

  // 書き直しの途中でほかの理由で尽きても、手元の下書きから出す。日記は欠けない。
  const exhausted = await runDiary([PAINFUL], [draftOf(RISKY_DIARY), new Error("broken")]);
  assert.equal(exhausted.result.diary, dropped.result.diary);

  // 全部の段落が当たっても、空の日記にはしない。
  const empty = await runDiary([PAINFUL], [draftOf("つらい時期を乗り越えたね。")]);
  assert.ok(empty.result.diary.trim());
});

test("気分の採点だけでもつらい日になり、普通の日はガードを掛けない", async () => {
  const mood = await runDiary([PLAIN], [draftOf(RISKY_DIARY), draftOf("川沿いを歩いたんだね。")], -4);
  assert.equal(mood.seen.length, 2);
  assert.ok(mood.lines.some((line) => /diary_care_day surface=nagi basis=mood care_hits=1 completed=true/.test(line)));

  const normal = await runDiary([PLAIN], [draftOf(RISKY_DIARY)]);
  assert.equal(normal.seen.length, 1);
  assert.equal(normal.seen[0].careDay, false);
  assert.equal(normal.result.diary, RISKY_DIARY);
});

test("つらい日のログに、誰の日かと本文が残らない", async () => {
  const { lines } = await runDiary([PAINFUL], [draftOf(RISKY_DIARY)]);
  const care = lines.filter((line) => /diary_care_day|CARE_GUARD/.test(line));
  assert.ok(care.length >= 2);
  for (const line of care) assert.doesNotMatch(line, /did:|run_id|つらい|うつ|乗り越え/);
  for (const line of lines.filter((item) => item.includes(" diary_run "))) assert.doesNotMatch(line, /care/);
});

test("段落を除くとき、隣の段落に文脈があっても正しい段落を選ぶ", () => {
  assert.equal(dropNarrativeCareParagraphs("散歩したね。\n\nしんどい日だったね。\n\nそれを乗り越えたね。\n\nおやすみ。"), "散歩したね。\n\nしんどい日だったね。\n\nおやすみ。");
  assert.equal(dropNarrativeCareParagraphs("散歩したね\n \nしんどい日を乗り越えたね"), "散歩したね");
  assert.equal(dropNarrativeCareParagraphs(RISKY_DIARY.replace("つらい時期を", "難しいボスを")), RISKY_DIARY.replace("つらい時期を", "難しいボスを"));
});

// ---- 分析 ----

const analysis = (over = {}) => JSON.stringify({
  analysisJa: "編み物が好きな人だよ。", analysisEn: "They love knitting.",
  taglineJa: "編み物と散歩を愛する人。", taglineEn: "A lover of knitting and walks.",
  tagsJa: ["編み物", "散歩", "お茶"], tagsEn: ["Knitting", "Walks", "Tea"], ...over,
});
const analysisInput = { displayName: "みなと", posts: ["ADHDと診断された", "編み物が好き"] };

test("Nagi の分析は、公言していても健康情報を本文・名刺・タグに残さない", async () => {
  const bad = analysis({
    analysisJa: "ADHDと付き合いながら過ごす人だよ。編み物が好きだね。",
    taglineEn: "Living with ADHD and yarn.", tagsJa: ["編み物", "ADHD", "お茶"], tagsEn: ["Knitting", "Focus", "Tea"],
  });
  const fixed = await withModel([bad, analysis()], () => generateNagiAnalysis(analysisInput));
  assert.equal(fixed.result.analysisJa, "編み物が好きな人だよ。");
  assert.ok(fixed.prompts[1].includes(careNarrativeCorrection(true)));
  assert.ok(fixed.prompts[0].includes("編み物が好き") && !fixed.prompts[0].includes("ADHDと診断された"));
  assert.match(fixed.logs[0], /route=nagi_analysis .*personal-health.*outcome=regenerated/);

  const { result, prompts } = await withModel([bad, bad], () => generateNagiAnalysis(analysisInput));
  assert.equal(prompts.length, 2);
  assert.equal(result.analysisJa, "編み物が好きだね。");
  assert.equal(result.analysisEn, "They love knitting.");
  // 名刺は、片方の言語だけに出ていても日英の対で落とす。
  assert.deepEqual([result.taglineJa, result.taglineEn], ["", ""]);
  assert.deepEqual([result.tagsJa, result.tagsEn], [["編み物", "お茶"], ["Knitting", "Tea"]]);

  const all = analysis({ analysisJa: "ADHDの人だよ。" });
  const empty = await withModel([all, all], () => generateNagiAnalysis(analysisInput));
  assert.equal(empty.result.analysisJa, ANALYSIS_CARE_FALLBACK.ja);
  assert.equal(findNarrativeCareRisks(ANALYSIS_CARE_FALLBACK.ja).length, 0);

  const ok = await withModel([analysis()], () => generateNagiAnalysis(analysisInput));
  assert.equal(ok.prompts.length, 1);
});

test("健康情報の投稿しか無い人の分析は、推測で作らせない", async () => {
  const nagi = await withModel([], () => generateNagiAnalysis({ displayName: "みなと", posts: [PAINFUL] }));
  assert.equal(nagi.result.analysisJa, ANALYSIS_CARE_FALLBACK.ja);
  assert.deepEqual([nagi.result.taglineJa, nagi.result.tagsJa], ["", []]);
  const bsky = await withModel([], () => generateAnalyzeResult(info("English", ["Living with chronic pain"])));
  assert.equal(bsky.result.analysis, ANALYSIS_CARE_FALLBACK.en);
});

test("Bluesky・Misskey の分析は日英とも、該当文を除き、称号も既定へ戻す", async () => {
  for (const [lang, bad, kept] of [
    ["日本語", "持病と向き合ってるね。散歩が好きだね。", "散歩が好きだね。"],
    ["English", "You live with chronic pain. You love walks.", "You love walks."],
  ]) {
    const reply = JSON.stringify({ analysis: bad, title_ja: "落ち込みの詩人", title_en: "Gentle Poet" });
    const { result, prompts } = await withModel([reply, reply], () => generateAnalyzeResult(info(lang)));
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1].includes(careNarrativeCorrection(lang === "日本語")));
    assert.deepEqual(result, { analysis: kept, title_ja: "全肯定の賢者", title_en: "Affirmative Sage" });
  }
});

// ---- 応援・お部屋・ゼンカツ・おやすみ・年表 ----

test("応援の判定は、告白が主題なら断り、つらい題材の作品は通すよう指示する", async () => {
  const { result, prompts } = await withModel(['[{"result":false,"comment":"告白が主題"}]'], () => judgeCheerSubject(info("日本語")));
  assert.equal(result.result, false);
  assert.match(prompts[0], /闘病記の漫画[^\n]*はOK/);
  assert.match(prompts[0], /告白そのものが主題\*\*のポストはNG/);
});

test("応援の宣伝文は、作者のつらい体験を称える文を除く", async () => {
  const bad = "色づかいがすてきだよ！闘病を乗り越えた強さがすごいね。";
  const { result, prompts } = await withModel([bad, bad], () => generateCheerResult(info("日本語")));
  assert.equal(prompts.length, 2);
  assert.equal(result, "色づかいがすてきだよ！ #全肯定応援団");
  const empty = await withModel(["闘病を乗り越えた強さがすごいね。", "闘病を乗り越えた強さがすごいね。"], () => generateCheerResult(info("日本語")));
  assert.match(empty.result, /すてきな作品を見つけたよ.* #全肯定応援団$/s);
});

test("お部屋の歓迎は、つらい投稿の中身を渡さず、あったことだけを伝える", async () => {
  for (const anniversary of [undefined, { ja: "誕生日", en: "Birthday" }]) {
    const prompt = buildRoomWelcomePrompt("みなと", [PLAIN, PAINFUL], anniversary);
    assert.ok(prompt.includes(PLAIN) && !prompt.includes(PAINFUL));
    assert.match(prompt, /載せていないつらい話がありました/);
    assert.doesNotMatch(prompt, /頑張ってて偉いよ/);
    assert.doesNotMatch(buildRoomWelcomePrompt("みなと", [PLAIN], anniversary), /載せていないつらい話/);
  }
  const bad = JSON.stringify({ ja: "来てくれてありがとう！しんどい日々を乗り越えたね。", en: "Thanks for coming!" });
  const { result, prompts } = await withModel([bad, bad], () => generateRoomWelcomeMessage("みなと", [PLAIN]));
  assert.equal(prompts.length, 2);
  assert.deepEqual(result, { ja: "来てくれてありがとう！", en: "Thanks for coming!" });
});

test("ゼンカツは、作者の意図がつらい話のときだけガードを掛け、書き直しでは意図を外す", async () => {
  const bad = JSON.stringify({ commentJa: "しんどい朝を乗り越える札だね。", commentEn: "A warm pick." });
  const good = JSON.stringify({ commentJa: "雨の朝に干すのがいいね。", commentEn: "A warm pick." });
  const fixed = await withModel([bad, good], () => generateZenkatsuComment(zenkatsu(PAINFUL)));
  assert.equal(fixed.result.commentJa, "雨の朝に干すのがいいね。");
  assert.ok(fixed.prompts[0].includes(PAINFUL) && !fixed.prompts[1].includes(PAINFUL));
  // お題が架空なので、意図がふつうなら「乗り越える」はそのまま。
  for (const note of [undefined, PLAIN]) {
    const plain = await withModel([bad], () => generateZenkatsuComment(zenkatsu(note)));
    assert.equal(plain.result.commentJa, "しんどい朝を乗り越える札だね。");
  }
});

test("おやすみは、当たったら人の投稿から来た材料を外して書き直す", async () => {
  const reply = (ja: string) => JSON.stringify({ textJa: ja, textEn: "Good night, everyone. See you tomorrow.", tomorrowJa: "図書室に行きたい" });
  const param = {
    currentMood: "ねむい",
    pickedPost: { displayName: "あおい", caption: "朝焼けの写真" },
    morningQuestion: { theme: "朝ごはんは？", answers: [{ summary: "パン", count: 3 }] },
  };
  const { result, prompts } = await withModel(
    [reply("あおいさんのつらい時期を乗り越えた話を紹介したよ。みんなおやすみ。"), reply("今日も一緒に過ごしてくれてありがとう。みんなおやすみなさい。")],
    () => generateGoodNight(param),
  );
  assert.equal(result.textJa, "今日も一緒に過ごしてくれてありがとう。みんなおやすみなさい。");
  assert.equal(result.tomorrowJa, "図書室に行きたい");
  assert.ok(prompts[0].includes("朝焼けの写真") && prompts[0].includes("朝ごはんは？"));
  assert.ok(!prompts[1].includes("朝焼けの写真") && !prompts[1].includes("朝ごはんは？"));
});

test("年表は、つらい出来事の節目を捨て、0件でも書き直しは1回まで", async () => {
  const item = (date: string, titleJa: string, evidence: string) =>
    ({ date, titleJa, titleEn: "A day", detailJa: "よい日だったね。", detailEn: "A good day.", evidence });
  const painful = item("2026-10-10", "入院の準備をした日", "荷物をゆっくり詰めていたよ。");
  const happy = item("2026-10-03", "一曲弾けた日", "はじめて一曲を通して弾けた日だったね。");
  const both = JSON.stringify({ highlights: [painful, happy] });
  const { result, prompts } = await withModel([both, both], () => generateChronicleMonth(chronicle()));
  assert.equal(prompts.length, 2);
  assert.deepEqual(result.highlights.map(({ date }) => date), ["2026-10-03"]);
  const none = await withModel([both, '{"highlights":[]}'], () => generateChronicleMonth(chronicle()));
  assert.deepEqual(none.result.highlights.map(({ date }) => date), ["2026-10-03"]);
});

// ---- ラジオ・DJ ----

const song: any = { title: "Sample Song", artist: "Sample Artist", songKey: "k" };
const radioInput = (posts: string[], memory: string[] = []): any => ({
  did: "did:plc:test", name: "みなと", slotKey: "2026-12-21-20", posts, memory, hasPrivatePost: false, song, fact: null,
});
const chatWith = (replies: string[]) => {
  const calls: any[][] = [];
  const chat: any = async (_feature: string, messages: any[]) => {
    calls.push(messages);
    return replies[Math.min(calls.length, replies.length) - 1];
  };
  return { chat, calls };
};

test("ラジオは、つらい投稿と記憶を渡さず、話題が無ければ曲の紹介だけにする", async () => {
  const good = JSON.stringify({ commentJa: "みなと、こんばんは。", commentEn: "Minato, good evening." });
  for (const input of [radioInput([PAINFUL]), radioInput([], [PAINFUL])]) {
    const { chat, calls } = chatWith([good]);
    await generateNagiRadioComments(input, { chat });
    const all = calls[0].map(({ content }) => content).join("\n");
    assert.ok(!all.includes(PAINFUL));
    assert.ok(all.includes(core(true)) && all.includes(core(false)));
    assert.match(all, /挨拶と曲の紹介、聴く誘いだけで構成/);
    assert.match(all, /落ち着いたやさしい声で話す/);
  }
  const { chat, calls } = chatWith([good]);
  await generateNagiRadioComments(radioInput([PLAIN]), { chat });
  assert.ok(calls[0][1].content.includes(PLAIN));
  assert.doesNotMatch(calls[0][0].content, /落ち着いたやさしい声で話す/);
});

test("ラジオは、文を除いたあとでも名前で呼びかける", async () => {
  const bad = JSON.stringify({ commentJa: "つらい日々を乗り越えたね。Sample Songを聴いてね。", commentEn: "Minato, enjoy the song." });
  const warn = mock.method(console, "warn", () => {});
  const { chat, calls } = chatWith([bad]);
  const result = await generateNagiRadioComments(radioInput([PLAIN]), { chat });
  warn.mock.restore();
  assert.equal(calls.length, 2);
  assert.equal(result.commentJa, "みなと、Sample Songを聴いてね。");
});

test("ラジオのコメントで取り上げる投稿に、つらい投稿を選ばない", async () => {
  const { chat, calls } = chatWith(['{"summary":"散歩","index":1}']);
  const picked = await selectNagiRadioPostContext([PAINFUL, PLAIN, "パンを焼いた"], "日本語", { chat });
  assert.equal(picked.commentPostIndex, 1);
  assert.ok(!calls[0][1].content.includes(PAINFUL));
  const only = await selectNagiRadioPostContext([PAINFUL], "日本語", { chat });
  assert.equal(only.commentPostIndex, 0);
});

test("DJ のコメントは日英とも正本を入れ、書き直しでは投稿を渡さない", async () => {
  const warn = mock.method(console, "warn", () => {});
  for (const [lang, bad, good] of [
    ["日本語", "つらい日々を乗り越えたあなたに。", "やわらかな音の曲だよ。"],
    ["English", "You overcame such a painful time.", "A soft and gentle song."],
  ]) {
    const { chat, calls } = chatWith([JSON.stringify({ comment: bad }), JSON.stringify({ comment: good })]);
    assert.equal(await buildMoodSongComment(PAINFUL, lang, song, { chat }), good);
    assert.ok(calls[0][0].content.includes(core(lang === "日本語")));
    assert.ok(calls[0][1].content.includes(PAINFUL) && !calls[1][1].content.includes(PAINFUL));
    const kept = chatWith([JSON.stringify({ comment: bad })]);
    assert.match(await buildMoodSongComment(PAINFUL, lang, song, { chat: kept.chat }), /Sample Song/);
  }
  warn.mock.restore();
});

test("リクエスト曲の紹介は、書き直しで過去の投稿を外し、曲は変えない", async () => {
  const reply = (comment: string) => JSON.stringify({ title: "Sample Song", artist: "Sample Artist", comment });
  const user = info("日本語", ["しっとりした曲をかけて", PAINFUL]);
  const { result, prompts } = await withModel(
    [reply("つらい日々を乗り越えたね。"), reply("静かな曲だよ。")],
    () => generateRecommendedSong(user, { title: "Sample Song", artist: "Sample Artist" }),
  );
  assert.deepEqual(result, { title: "Sample Song", artist: "Sample Artist", comment: "静かな曲だよ。" });
  assert.ok(prompts[0].includes(PAINFUL) && !prompts[1].includes(PAINFUL));
  assert.ok(prompts[1].includes("しっとりした曲をかけて"));
});

test("つらい話の判定は、ふつうの愚痴や趣味の投稿を拾わない", () => {
  for (const text of [PAINFUL, "しんどくて起き上がれない"]) assert.ok(isPainfulText(text), text);
  for (const text of [PLAIN, "仕事が山積みで終電だった", "痛バを作った", "ガチャ爆死した"]) assert.ok(!isPainfulText(text), text);
});

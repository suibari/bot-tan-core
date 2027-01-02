import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  CARE_FALLBACK_REPLIES_EN,
  CARE_FALLBACK_REPLIES_JA,
  careCorrection,
  findCareRisks,
  findLaughRisks,
  isCareContext,
  LAUGH_FALLBACK_REPLY_EN,
  LAUGH_FALLBACK_REPLY_JA,
  withCareGuard,
} from "../src/ai/careGuard.js";
import { careTopicRules } from "../src/ai/careRules.js";
import { resolveReplyDirectives } from "../src/ai/generateAffirmativeWord.js";
import { hasLaugh, isLaughing, isLaughOnly, isLossOrRage, mentionsLoss } from "../src/ai/replyCareContext.js";
import { templatesForPost } from "../src/predefinedAffirmation.js";
import { classifyProductionPredefinedReply, createPredefinedReply } from "../src/predefinedReplyPipeline.js";

// 例文はすべて合成。実在の利用者の投稿を写さないこと。
const FRENCH = "Super content que mon hamster soit mort 💀\nPUTAIN DE SALOPERIE DE MEEEERDE !!";

const LOSS = [
  FRENCH,
  "Mon chat est décédé hier soir", "J'ai perdu ma grand-mère cette semaine", "Ma tortue est morte ce matin",
  "Se murió mi canario", "Mi abuela falleció anoche", "Hoy fue el entierro de un amigo", "Mi perro está muerto",
  "Mein Wellensittich ist tot", "Meine Katze ist gestern gestorben", "Nach dem Tod meines Bruders ist alles leer",
  "Meu peixinho morreu", "Minha avó faleceu hoje", "Perdi meu cachorro ontem",
  "우리 햄스터가 죽었어", "할머니가 돌아가셨어요", "강아지가 무지개다리를 건넜어요",
  "我养的金鱼死了", "外婆昨天去世了", "我的貓過世了",
  "My goldfish is dead", "my hamster died", "we had to put our dog down", "he's dead and I can't believe it",
  "うちの金魚が死んだ", "飼ってた猫が死んじゃった", "祖母が亡くなった",
  // 笑いを添えていても、死の話からは外さない。
  "my goldfish is dead lol",
];

const RAGE = [
  "VIE DE MERDE, FAIT CHIER", "Mais quelle bande de connards", "MEEEEERDE", "va te faire foutre",
  "ME CAGO EN TODO", "qué puta mierda de día", "hijo de puta",
  "SO EINE VERDAMMTE SCHEISSE", "Verpiss dich", "was für ein Arschloch",
  "QUE MERDA, VAI SE FODER", "filho da puta",
  "씨발 진짜", "ㅅㅂ 진짜", "개새끼들",
  "他妈的！！", "真是狗屎",
  "FUCK THIS", "fuck my life", "what a piece of shit",
  "ふざけんなよ", "クソが！！",
];

/** 死や悪態の語を含むが、笑い・喜び・慣用句・別の語。 */
const PLAIN = [
  "mdr je suis morte de rire", "je suis mort de faim", "j'suis mort", "C'est putain de génial", "Ma fille adore les crêpes",
  "Il est content de son amorti", "J'ai perdu mes clés", "on se voit au point mort",
  "me muero de risa", "estoy muerto de cansancio", "Feliz Día de Muertos", "el concierto estuvo de puta madre", "¡Qué alegría!",
  "morri de rir", "tô morta de sono", "eu luto pelos meus sonhos",
  "ich bin vor Lachen gestorben", "Das ist scheiße geil", "Tot ziens, fijne avond", "alles in Ordnung bis Totensonntag",
  "웃겨 죽겠다", "배고파 죽겠어", "씨발 존나 좋아", "시발점이 되는 하루", "전복죽 먹었어",
  "笑死我了", "累死了", "他妈的好吃", "今天好开心",
  "I'm dead 😂", "I almost died laughing", "FUCK YES I GOT THE TICKETS", "the deadline is tomorrow", "my phone is dead", "chat is dead today",
  "I'm dead serious about this cake", "died 30 times but finally beat the boss", "Red Dead is so good",
  "面白すぎて死んだ", "笑い死んだwww", "尊すぎて死んだ", "死ぬほどおいしい", "必死に走った", "ボスに30回死んだけど勝てた", "尊くて死ねる",
  "クソガキがかわいい", "その他界隈の人もどうぞ", "死亡フラグ回収した", "泥のように眠って死んだようにすっきり",
];

test("死・喪失・強い悪態を、日英以外の言語でも配慮の対象にする", () => {
  for (const text of LOSS) assert.ok(mentionsLoss(text), text);
  for (const text of [...LOSS, ...RAGE]) assert.ok(isLossOrRage(text), text);
});

test("笑い・喜び・慣用句では配慮の対象にしない", () => {
  for (const text of PLAIN) assert.ok(!isLossOrRage(text), text);
  // 笑いながらの悪態は、感情が溢れているのではない。
  assert.ok(!isLossOrRage("mdr quel connard ce chat 😂"));
});

test("定型文の評価コーパスの明るい投稿は、配慮の対象に1件も入らない", () => {
  const cases = JSON.parse(
    readFileSync(new URL("../../../scripts/fixtures/predefinedReplyEvaluationCases.json", import.meta.url), "utf8"),
  );
  const bright = cases.filter((item: any) => item.expectedLabel !== "negative");
  assert.ok(bright.length >= 90);
  for (const item of bright) assert.ok(!isLossOrRage(item.text), item.text);
});

test("返信用の語は、日記や総評が見る判定（isCareContext）を広げない", () => {
  for (const text of ["Mein Wellensittich ist tot", "ふざけんなよ", "ME CAGO EN TODO", "うちの金魚が死んだ"]) {
    assert.ok(!isCareContext([text]), text);
  }
});

test("笑いの表現と、笑いだけの返信を見分ける", () => {
  for (const reply of ["MDR !", "mdrrr", "LOL!", "lol 😂", "笑", "www", "ｗｗｗ", "（笑）", "草", "jajaja", "kkkk", "ㅋㅋㅋ", "哈哈哈", "hahaha!", "😂😂", "PTDR", "ハハハ", "みなと、www"]) {
    assert.ok(isLaughOnly(reply, "みなと"), reply);
  }
  for (const reply of ["笑顔がすてき", "一緒に笑って過ごそうね", "苦笑", "www.example.com を見てね", "庭の草", "Hallo", "はい", "haiku", "OK!", "hi!", "So happy for you"]) {
    assert.ok(!hasLaugh(reply), reply);
  }
  assert.ok(hasLaugh("それは最高すぎるw"));
  assert.ok(!isLaughOnly("LOL this is perfect!!"));
  // 💀 は「死」にも使うので、本人が笑っている根拠にしない。
  assert.ok(!isLaughing("mon poisson 💀"));
});

const info = (post: string, overrides: Record<string, unknown> = {}) =>
  ({
    follower: { did: "did:plc:caretest", handle: "care.example", displayName: "みなと" },
    posts: [post], langStr: "French", ...overrides,
  }) as any;
const turn = (role: string, text: string) => ({ role, parts: [{ text }] });

test("笑いの返信は、死・悪態・つらい話では少しでも、ふつうの話では笑いだけのときに止める", () => {
  const cases: [any, string, string[]][] = [
    [info(FRENCH), "MDR !", ["laugh-care"]],
    [info(FRENCH), "Oh non, quelle journée 💀", ["laugh-care"]],
    [info(FRENCH), "Je suis vraiment désolée pour ton hamster.", []],
    [info("my goldfish is dead lol"), "lol", ["laugh-care"]],
    [info("VIE DE MERDE"), "Haha, courage !", ["laugh-care"]],
    [info("手首がもう半年も治らない"), "それは大変だねw", ["laugh-care"]],
    // 直前に死の話をしていれば、短い続きでも笑わない。本人が笑い出したら止めない。
    [info("うん、そうなんだ", { history: [turn("user", "金魚が死んだ"), turn("model", "そっか…")] }), "あはは", ["laugh-care"]],
    [info("でも昨日の猫の顔www", { history: [turn("user", "金魚が死んだ")] }), "あはは", []],
    [info("Je mange des crêpes"), "MDR !", ["laugh-only"]],
    [info("Je mange des crêpes"), "Miam, haha, trop bien !", []],
    // 相手が笑っていれば、笑いだけでもよい。
    [info("mdr mon chat est tombé du canapé"), "MDR !", []],
    [info("ほんとそれ", { history: [turn("user", "寝言が面白すぎるwww")] }), "www", []],
    // 昔の記憶では止めない。
    [info("カレー作った", { notableMemory: { content: "祖母が亡くなった", occurredAt: new Date() } }), "おいしそう！いいにおいがしそうw", []],
  ];
  for (const [userinfo, reply, expected] of cases) {
    assert.deepEqual(findLaughRisks(userinfo, reply), expected, `${userinfo.posts[0]} / ${reply}`);
  }
});

test("死の話では「安らかに」を止めず、「楽になって」は止める", () => {
  assert.deepEqual(findCareRisks(["うちの金魚が死んだ"], "安らかに眠ってね"), []);
  assert.deepEqual(findCareRisks(["うちの金魚が死んだ"], "早く楽になれたらいいね"), ["ja-raku"]);
});

test("笑いの返信は1回だけ書き直し、残れば場面に合う定型文にする", async () => {
  const run = async (userinfo: any, replies: string[]) => {
    const corrections: (string | undefined)[] = [];
    const result = await withCareGuard<string>({
      route: "affirmative", userinfo,
      generate: async (correction) => { corrections.push(correction); return replies[corrections.length - 1]; },
      getText: (text) => text, replaceText: (_old, text) => text,
    });
    return { result, corrections };
  };
  const quiet = "Je suis désolée pour ton hamster.";
  const fixed = await run(info(FRENCH), ["MDR !", quiet]);
  assert.equal(fixed.result, quiet);
  assert.equal(fixed.corrections.length, 2);
  // 笑いだけの問題なら、「楽になる」の書き直しは頼まない。
  assert.match(fixed.corrections[1]!, /answered with laughter/);
  assert.ok(!fixed.corrections[1]!.includes(careCorrection(false)));

  const replaced = await run(info(FRENCH), ["MDR !", "LOL"]);
  assert.ok((CARE_FALLBACK_REPLIES_EN as readonly string[]).includes(replaced.result));
  // つらい話ではないのに笑いだけが残ったら、なぐさめではなく、ふつうのお礼にする。
  assert.equal((await run(info("Je mange des crêpes"), ["MDR !", "MDR"])).result, LAUGH_FALLBACK_REPLY_EN);
  assert.equal((await run(info("カレー作った", { langStr: "日本語" }), ["www", "www"])).result, LAUGH_FALLBACK_REPLY_JA);
  // 楽しい投稿には手を出さない。
  assert.equal((await run(info("mdr mon chat est tombé"), ["MDR !"])).corrections.length, 1);
});

test("配慮ルールに、言語を問わないことと、笑いで返してよい場面が入る", () => {
  for (const route of ["affirmative", "conversation", "whimsical", "question"] as const) {
    assert.match(careTopicRules(route, true), /どの言語で書かれていても/);
    assert.match(careTopicRules(route, true), /笑いだけの返信は、相手自身が笑っていると/);
    assert.match(careTopicRules(route, false), /whatever language they are written in/);
    assert.match(careTopicRules(route, false), /Reply with nothing but laughter/);
  }
});

test("死・喪失・強い悪態には、気分の採点にかかわらず演出札を入れない", async () => {
  const deps = {
    scoreMood: async () => ({ valence: 4, expressive: true }),
    selectNeta: () => ({ id: "x", ja: "", en: "" }) as any,
  };
  const care = await resolveReplyDirectives(info(FRENCH), deps);
  assert.equal(care.neta, undefined);
  assert.ok(care.careAngle?.tiers.some((tier) => tier === "heavy"));
  assert.ok((await resolveReplyDirectives(info("Trop contente de mon concert !"), deps)).neta);
});

test("定型文: 死・喪失・強い悪態は、LLM が positive と答えても静かな文だけになる", async () => {
  let asked = 0;
  const classifyThreeWay = async () => { asked += 1; return "positive" as const; };
  const result = await classifyProductionPredefinedReply({ text: FRENCH, languageName: "French" }, { classifyThreeWay });
  assert.deepEqual([result.label, result.specialRule, result.llmCalls, asked], ["negative", "care", 0, 0]);
  // あいさつより優先する。
  const morning = await classifyProductionPredefinedReply({ text: "おはよう。昨日、祖母が亡くなった", languageName: "日本語" }, { classifyThreeWay });
  assert.equal(morning.label, "negative");

  for (const random of [0, 0.3, 0.6, 0.99]) {
    const sources: string[] = [];
    await createPredefinedReply(
      { text: FRENCH, languageName: "French", displayName: "みなと" },
      { surface: "bsky", selectorMode: "random" },
      { classify: async () => ({ ...result, label: "positive" }), random: () => random, translate: async (text) => { sources.push(text); return text; } },
    );
    assert.ok((CARE_FALLBACK_REPLIES_EN as readonly string[]).includes(sources[0]), sources[0]);
  }
  assert.deepEqual(templatesForPost("positive", "うちの金魚が死んだ", true), [...CARE_FALLBACK_REPLIES_JA]);
});

test("定型文: 笑いの文は、相手が笑っているときだけ候補に入る", async () => {
  const joy = templatesForPost("positive", "J'ai eu mes places de concert !", false);
  assert.ok(joy.length > 50);
  assert.ok(!joy.some((text) => hasLaugh(text)));
  assert.ok(templatesForPost("positive", "mdr mon chat est tombé 😂", false).includes("LOL!"));
  // 訳した結果が笑いになったら、原文のまま返す。
  const post = (text: string) => createPredefinedReply(
    { text, languageName: "French", displayName: "みなと" },
    { surface: "bsky", selectorMode: "random" },
    { classifyThreeWay: async () => "positive", random: () => 0.5, translate: async () => "MDR !" },
  );
  assert.ok(!hasLaugh(await post("J'ai eu mes places de concert !")));
  assert.ok(!hasLaugh(await post(FRENCH)));
  assert.equal(await post("mdr mon chat est tombé 😂"), "MDR !");
  for (const label of ["neutral", "negative", "morning", "night", "gj", "hny"] as const) {
    for (const japanese of [true, false]) assert.ok(templatesForPost(label, "Hello", japanese).length > 0);
  }
});

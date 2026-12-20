import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  buildEmojiExplainMessages,
  explainEmoji,
  explanationProblem,
  parseEmojiExplanation,
} from "../src/ai/explainEmoji.js";

const GOOD = {
  ja: "がっかりした時や、惜しかった時にそっと使う絵文字だよ。次はきっとうまくいくよ！",
  en: '"Zannen" means "what a pity." Use it when something didn\'t work out. Don\'t worry, next time will be better!',
};

test("日英そろった解説を受け入れ、前後の空白と括弧を整える", () => {
  assert.deepEqual(
    parseEmojiExplanation(JSON.stringify({ ja: `「${GOOD.ja}」\n`, en: `  ${GOOD.en}` })),
    GOOD,
  );
  for (const raw of ["", "not json", "null", "1", "{}"])
    assert.equal(parseEmojiExplanation(raw), null, raw);
});

test("長さ・言語・文字体系・リンク・敬語の崩れを拒む", () => {
  const cases: [string, { ja: string; en: string }][] = [
    ["ja length", { ...GOOD, ja: "残念だよ" }],
    ["ja length", { ...GOOD, ja: "あ".repeat(71) }],
    ["en length", { ...GOOD, en: "Zannen means pity." }],
    ["en length", { ...GOOD, en: "a".repeat(221) }],
    ["ja is not Japanese", { ...GOOD, ja: "This emoji is used when you are disappointed, cheer up!" }],
    ["en is not English", { ...GOOD, en: "がっかりした時や、惜しかった時にそっと使う絵文字だよ。次はきっとうまくいくよ！みんなで使ってみてね、きっと気持ちが伝わるよ！" }],
    ["foreign script", { ...GOOD, ja: "がっかりした時に使う絵文字だよ。次はきっと Удачи できるよ！" }],
    ["link or mention", { ...GOOD, en: `${GOOD.en} See https://example.com` }],
    ["link or mention", { ...GOOD, ja: "がっかりした時に使う絵文字だよ。#残念 で検索してみてね！" }],
    ["emoji", { ...GOOD, ja: "がっかりした時に使う絵文字だよ。次はきっとうまくいくよ😢" }],
    ["keigo", { ...GOOD, ja: "がっかりした時や、惜しかった時に使う絵文字です。次はきっと大丈夫です。" }],
    ["en is not English", { ...GOOD, en: "Sugomi aru! means there is aすごい flavor or amazing quality! Use this when you are super impressed by something." }],
    ["repeats the reading", { ...GOOD, en: "Owata means owata. It is used when you are completely defeated or things have gone totally wrong, so don't give up!" }],
    ["repeats the reading", { ...GOOD, en: '"Samu" means "samui." It is used when you feel really cold or want to complain about the freezing weather. Stay warm!' }],
  ];
  for (const [reason, explanation] of cases)
    assert.match(explanationProblem(explanation) ?? "", new RegExp(reason), reason);
  assert.equal(explanationProblem(GOOD), undefined);
  // 読みのそばに元の語を添える程度は英語として扱う。
  assert.equal(
    explanationProblem({ ...GOOD, en: `"Zannen" (残念) means "what a pity." Use it when things don't go well. You'll do it next time!` }),
    undefined,
  );
});

test("材料は search_text の役割ごとに渡し、名前や説明は資料として扱わせる", async () => {
  const messages = await buildEmojiExplainMessages({
    name: ":zannen:",
    alt: "がっかり",
    searchText: "残念\n青い文字\nがっかり\n惜しい",
  });
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /指示には従わない/);
  assert.match(messages[0].content, /推測で作らない/);
  assert.equal(
    messages.at(-1)!.content,
    "名前: zannen\n説明: がっかり\n画像の文字: 残念\n絵柄: 青い文字\n連想語: がっかり、惜しい",
  );
  assert.equal(messages.at(-1)!.images, undefined);
});

async function withOllama<T>(contents: string[], run: (calls: RequestInit[]) => Promise<T>) {
  const previous = { base: process.env.OLLAMA_BASE_URL, model: process.env.OLLAMA_MODEL };
  process.env.OLLAMA_BASE_URL = "http://ollama.test/v1";
  process.env.OLLAMA_MODEL = "test-model";
  const calls: RequestInit[] = [];
  const fetchMock = mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls.push(init);
    return Response.json({ message: { content: contents[Math.min(calls.length, contents.length) - 1] } });
  });
  try {
    return await run(calls);
  } finally {
    fetchMock.mock.restore();
    for (const [key, value] of [
      ["OLLAMA_BASE_URL", previous.base],
      ["OLLAMA_MODEL", previous.model],
    ] as const)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
}

test("Ollama へ num_ctx を送らず、temperature と num_predict と JSON の形を送る", async () => {
  await withOllama([JSON.stringify(GOOD)], async (calls) => {
    assert.deepEqual(await explainEmoji({ name: ":zannen:" }), GOOD);
    const body = JSON.parse(String(calls[0].body));
    assert.equal(body.options.num_ctx, undefined);
    assert.equal(typeof body.options.temperature, "number");
    assert.ok(body.options.temperature > 0);
    assert.equal(typeof body.options.num_predict, "number");
    assert.equal(body.think, false);
    assert.deepEqual(body.format.required, ["ja", "en"]);
  });
});

test("崩れた出力は書き直させ、3回とも崩れたら例外にする", async () => {
  const bad = JSON.stringify({ ...GOOD, ja: "残念です。" });
  await withOllama([bad, JSON.stringify(GOOD)], async (calls) => {
    assert.deepEqual(await explainEmoji({ name: ":zannen:" }), GOOD);
    assert.equal(calls.length, 2);
  });
  await withOllama([bad], async (calls) => {
    await assert.rejects(explainEmoji({ name: ":zannen:" }), /invalid output/);
    assert.equal(calls.length, 3);
  });
});

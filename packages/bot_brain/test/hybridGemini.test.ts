import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { gemini } from "../src/ai/index.js";
import { generateSingleResponseWithScore } from "../src/ai/util.js";
import { conversation } from "../src/ai/conversation.js";

/**
 * Gemini ハイブリッド（#334）で、呼び出し側が provider: "gemini" を明示したときの生成。
 *
 * - Google Search / URL Context のツールは送らない（Grounding に Gemini は使わない）。
 * - その場調べの材料は、ローカルと同じ自前の Grounding で指示側へ入れ、ユーザ投稿は後ろに残す。
 * - 失敗しても内部で再試行しない（呼び出し側がローカルで作り直す）。
 */

process.env.GEMINI_API_KEY ??= "test-key";

afterEach(() => mock.restoreAll());

const RESEARCH = "- 薬屋のひとりごと 第3期 — 10月2日放送開始";
const USER_POST = "今日は薬屋のひとりごとを観た！";

const userinfo = {
  follower: { did: "did:plc:alice", handle: "alice.test", displayName: "アリス" },
  posts: [USER_POST],
  langStr: "日本語",
  researchMemory: RESEARCH,
} as any;

const hybridOptions = {
  provider: "gemini" as const,
  model: "gemini-3.5-flash-lite",
  serviceTier: "standard" as const,
  timeoutMs: 20_000,
};

test("肯定返信：Google のツールを送らず、材料は指示側・ユーザ投稿は後ろ", async () => {
  const calls: any[] = [];
  mock.method(gemini.models, "generateContent", async (params: any) => {
    calls.push(params);
    return { text: '{"comment":"いいね！","score":80}', usageMetadata: {} };
  });

  const result = await generateSingleResponseWithScore(
    { instructions: "INSTRUCTIONS", userPost: USER_POST },
    userinfo,
    hybridOptions,
  );

  assert.equal(result.comment, "いいね！");
  assert.equal(calls.length, 1);
  const [params] = calls;
  assert.equal(params.model, "gemini-3.5-flash-lite");
  assert.equal(params.config.tools, undefined, "googleSearch / urlContext を送ってはいけない");
  assert.equal(params.config.serviceTier, "standard");
  assert.equal(params.config.httpOptions?.timeout, 20_000);
  // 指示 → ユーザ投稿 の順。材料は指示側（contents[0]）に入り、投稿より前にある。
  assert.equal(params.contents.length, 2);
  assert.match(String(params.contents[0]), /^INSTRUCTIONS/);
  assert.match(String(params.contents[0]), /grounding_research/);
  assert.match(String(params.contents[0]), /薬屋のひとりごと 第3期/);
  assert.equal(params.contents[1], USER_POST);
  // 内部向けの指定は API へ混ぜない
  assert.equal(params.feature, undefined);
  assert.equal(params.groundingAnchor, undefined);
  assert.equal(params.maxTextLength, undefined);
});

test("肯定返信：Gemini が失敗しても内部で再試行しない（URL Context の付け直しもしない）", async () => {
  let calls = 0;
  mock.method(gemini.models, "generateContent", async () => {
    calls += 1;
    throw Object.assign(new Error("unavailable"), { status: 503 });
  });
  await assert.rejects(
    generateSingleResponseWithScore(
      { instructions: "INSTRUCTIONS", userPost: USER_POST },
      {
        ...userinfo,
        urlContextEnabled: true,
        embed: { uri_embed: "https://example.com/a" },
      },
      hybridOptions,
    ),
    (error: any) => error?.status === 503,
  );
  assert.equal(calls, 1);
});

test("会話：Google のツールを送らず、構造化出力は responseJsonSchema で渡す", async () => {
  const calls: any[] = [];
  mock.method(gemini.models, "generateContent", async (params: any) => {
    calls.push(params);
    return { text: '{"reply":"そうなんだ！"}', usageMetadata: {} };
  });

  const result = await conversation({ ...userinfo, history: [] }, hybridOptions);

  assert.equal(result.text_bot, "そうなんだ！");
  assert.equal(calls.length, 1);
  const [params] = calls;
  assert.equal(params.model, "gemini-3.5-flash-lite");
  assert.equal(params.config.tools, undefined);
  assert.equal(params.config.responseSchema, undefined);
  assert.equal(params.config.responseMimeType, "application/json");
  assert.equal((params.config.responseJsonSchema as any)?.type, "object");
  assert.equal(params.config.serviceTier, "standard");
  assert.equal(params.config.httpOptions?.timeout, 20_000);
  const contents = JSON.stringify(params.contents);
  assert.match(contents, /grounding_research/);
  assert.match(contents, /薬屋のひとりごと 第3期/);
});

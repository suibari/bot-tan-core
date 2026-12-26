import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { resetAiRouteCache } from "@bsky-affirmative-bot/shared-configs";
import {
  buildMonologueEmojiMessages,
  decorateMonologueEmojis,
  MONOLOGUE_EMOJI_MAX,
  parseMonologueEmojiResponse,
  removeUnicodeEmoji,
  type MonologueEmojiCandidate,
} from "../src/ai/decorateMonologueEmojis.js";

const candidate = (name: string, ja: string): MonologueEmojiCandidate => ({
  name,
  uri: `at://did:plc:author/blue.moji.collection.item/${name.slice(1, -1)}`,
  explanation: { ja, en: `${ja} (en)` },
});
const candidates = [
  candidate(":nemui:", "ねむいときの顔。"),
  candidate(":ofuton:", "おふとんに包まる絵。"),
  candidate(":a:", "a"),
  candidate(":b:", "b"),
  candidate(":c:", "c"),
  candidate(":d:", "d"),
  candidate(":e:", "e"),
];
const base = { textJa: "ねむい、あと5分だけ", textEn: "so sleepy, just five more minutes." };
const output = (textJa: string, textEn: string) => JSON.stringify({ emojis: [], textJa, textEn });

test("日英に同じ :name: を差し込んだ出力だけを通し、選んだ絵文字の URI を返す", () => {
  const result = parseMonologueEmojiResponse(
    output("ねむい :nemui: 、あと5分だけ:ofuton:", "so sleepy :nemui:, just five more minutes. :ofuton:"),
    base,
    candidates,
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.textJa, "ねむい :nemui: 、あと5分だけ:ofuton:");
  assert.equal(result.textEn, "so sleepy :nemui:, just five more minutes. :ofuton:");
  assert.deepEqual(result.emojis.map((e) => e.uri), [candidates[0].uri, candidates[1].uri]);
});

test("候補外の名前・6個以上・本文の書き換え・URL の混入・日英の食い違いを弾く", () => {
  const cases: Array<[string, string, string]> = [
    ["unknown_emoji", "ねむい:other:、あと5分だけ", "so sleepy :other:, just five more minutes."],
    // 英語側だけ候補外でも弾く。
    ["unknown_emoji", "ねむい:nemui:、あと5分だけ", "so sleepy :other:, just five more minutes."],
    [
      "too_many",
      "ねむい:a::b::c::d::e::nemui:、あと5分だけ",
      "so sleepy :a::b::c::d::e::nemui:, just five more minutes.",
    ],
    ["text_changed", "ねむすぎ:nemui:、あと5分だけ", "so sleepy :nemui:, just five more minutes."],
    ["text_changed", "ねむい:nemui:、あと5分だけ", "so very sleepy :nemui:, just five more minutes."],
    // Unicode の絵文字を足すのも書き換え。
    ["text_changed", "ねむい:nemui:😴、あと5分だけ", "so sleepy :nemui:, just five more minutes."],
    ["language_mismatch", "ねむい:nemui:、あと5分だけ", "so sleepy, just five more minutes."],
    ["language_mismatch", "ねむい:nemui:、あと5分だけ", "so sleepy :ofuton:, just five more minutes."],
    ["language_mismatch", "ねむい:nemui::nemui:、あと5分だけ", "so sleepy :nemui:, just five more minutes."],
    ["invalid_json", "", ""],
  ];
  for (const [reason, textJa, textEn] of cases) {
    const raw = reason === "invalid_json" ? "not json" : output(textJa, textEn);
    assert.deepEqual(parseMonologueEmojiResponse(raw, base, candidates), { ok: false, reason }, `${textJa} / ${textEn}`);
  }
  // 材料に無い URL は、書き換えより先に URL として弾く。
  assert.deepEqual(
    parseMonologueEmojiResponse(
      output("ねむい:nemui:、あと5分だけ https://x.com/bottan", "so sleepy :nemui:, just five more minutes."),
      base,
      candidates,
    ),
    { ok: false, reason: "unsourced_url" },
  );
  assert.equal(MONOLOGUE_EMOJI_MAX, 5);
});

test("本文に元からある URL はそのまま通す", () => {
  const withLink = { textJa: "これ https://example.com/a", textEn: "this https://example.com/a" };
  assert.equal(
    parseMonologueEmojiResponse(output("これ:nemui: https://example.com/a", "this :nemui: https://example.com/a"), withLink, candidates).ok,
    true,
  );
});

test("0個なら none_chosen（元の本文で出す）。元から :name: がある本文は触らない", () => {
  assert.deepEqual(parseMonologueEmojiResponse(output(base.textJa, base.textEn), base, candidates), {
    ok: false,
    reason: "none_chosen",
  });
  assert.deepEqual(
    parseMonologueEmojiResponse(output("a:nemui:", "a :nemui:"), { textJa: "a:x:", textEn: "a" }, candidates),
    { ok: false, reason: "already_has_alias" },
  );
});

test("候補の解説は指示側、本文はいちばん後ろに置く", () => {
  const messages = buildMonologueEmojiMessages(base, candidates.slice(0, 2), 32_768);
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /- :nemui:（ねむいときの顔。）/);
  assert.doesNotMatch(messages[0].content, /あと5分だけ/);
  assert.equal(messages.at(-1)!.role, "user");
  assert.match(messages.at(-1)!.content, /あと5分だけ[\s\S]*five more minutes\.<\/textEn>\n<\/monologue>$/);
});

test("Unicode の絵文字だけを外す", () => {
  assert.equal(removeUnicodeEmoji("ねむい☕️ あと5分"), "ねむい あと5分");
  assert.equal(removeUnicodeEmoji("sleepy 😴"), "sleepy");
  assert.equal(removeUnicodeEmoji("ねむい:nemui:"), "ねむい:nemui:");
});

const withOllama = async (fn: () => Promise<void>) => {
  const previous = { base: process.env.OLLAMA_BASE_URL, model: process.env.OLLAMA_MODEL };
  process.env.OLLAMA_BASE_URL = "http://ollama.test:11434/v1";
  process.env.OLLAMA_MODEL = "local-test-model";
  try {
    await fn();
  } finally {
    if (previous.base === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = previous.base;
    if (previous.model === undefined) delete process.env.OLLAMA_MODEL;
    else process.env.OLLAMA_MODEL = previous.model;
  }
};

test("候補が0件なら Ollama を呼ばない", async () => {
  await withOllama(async () => {
    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("should not be called");
    });
    try {
      assert.deepEqual(await decorateMonologueEmojis(base, []), { ok: false, reason: "no_candidates" });
      assert.equal(fetchMock.mock.callCount(), 0);
    } finally {
      fetchMock.mock.restore();
    }
  });
});

test("num_ctx を送らず、temperature と num_predict と候補の enum を送る", async () => {
  await withOllama(async () => {
    let body: any;
    const fetchMock = mock.method(globalThis, "fetch", async (_input: any, init: any) => {
      body = JSON.parse(String(init.body));
      return Response.json({
        message: {
          content: JSON.stringify({
            emojis: [":nemui:"],
            textJa: "ねむい:nemui:、あと5分だけ",
            textEn: "so sleepy :nemui:, just five more minutes.",
          }),
        },
      });
    });
    try {
      const result = await decorateMonologueEmojis(base, candidates.slice(0, 2));
      assert.equal(result.ok, true);
      assert.equal("num_ctx" in body.options, false);
      assert.equal(typeof body.options.temperature, "number");
      assert.ok(body.options.temperature > 0);
      assert.equal(typeof body.options.num_predict, "number");
      assert.deepEqual(body.format.properties.emojis.items.enum, [":nemui:", ":ofuton:"]);
      assert.deepEqual(Object.keys(body.format.properties), ["emojis", "textJa", "textEn"]);
      assert.match(body.messages.at(-1).content, /あと5分だけ/);
    } finally {
      fetchMock.mock.restore();
    }
  });
});

test("ルートがローカル以外なら呼ばずに投げる", async () => {
  const previous = process.env.AI_ROUTE_NAGI_MONOLOGUE_EMOJI;
  process.env.AI_ROUTE_NAGI_MONOLOGUE_EMOJI = "lite-standard";
  resetAiRouteCache();
  const fetchMock = mock.method(globalThis, "fetch", async () => {
    throw new Error("should not be called");
  });
  try {
    await assert.rejects(decorateMonologueEmojis(base, candidates), /local Ollama/);
    assert.equal(fetchMock.mock.callCount(), 0);
  } finally {
    fetchMock.mock.restore();
    if (previous === undefined) delete process.env.AI_ROUTE_NAGI_MONOLOGUE_EMOJI;
    else process.env.AI_ROUTE_NAGI_MONOLOGUE_EMOJI = previous;
    resetAiRouteCache();
  }
});

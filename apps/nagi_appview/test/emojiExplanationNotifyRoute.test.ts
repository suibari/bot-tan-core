import assert from "node:assert/strict";
import test from "node:test";

/**
 * 絵文字の解説の通知を、通常のモデレーション通知と別の Webhook へ出す。
 * 専用の Webhook を設定したときの振り分けを見る（未設定時のフォールバックは moderationNotify.test.ts）。
 * config は読み込み時に env を読むので、import より前に設定する。
 */
process.env.NAGI_BOT_DID ??= "did:plc:bot";
process.env.OPENAI_API_KEY ??= "test-key";
process.env.NAGI_MODERATION_DISCORD_WEBHOOK_URL = "https://discord.example/moderation";
process.env.NAGI_EMOJI_EXPLANATION_DISCORD_WEBHOOK_URL = "https://discord.example/emoji-explanation";
process.env.ALLOW_DEV_APPVIEW_NOTIFICATIONS = "true";
process.env.DISCORD_BOT_INTERNAL_PORT = "3906";

const notify = await import("../src/services/moderation/notify.js");
const { emojiExplanationDiscordWebhookUrl } = await import("../src/config.js");

const BOT_URL = "http://127.0.0.1:3906/moderation/notices";
const MODERATION_WEBHOOK = "https://discord.example/moderation";
const EXPLANATION_WEBHOOK = "https://discord.example/emoji-explanation";

type Sent = { url: string; body: unknown };

/** 送信先を記録する fetch。bot は `bot` の応答を返し、Webhook は常に成功する。 */
async function capture(bot: () => Response, run: () => Promise<void>): Promise<Sent[]> {
  const originalFetch = globalThis.fetch;
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, body: init?.body });
    if (url === BOT_URL) return bot();
    assert.ok([MODERATION_WEBHOOK, EXPLANATION_WEBHOOK].includes(url), `unexpected fetch ${url}`);
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
  return sent;
}

const botDown = () => new Response(null, { status: 503 });
const botUp = () => new Response(null, { status: 204 });
const urls = (sent: Sent[]) => sent.map((entry) => entry.url);

const explanation = {
  uri: "at://did:plc:maker/blue.moji.collection.item/blessing",
  name: ":blessing:",
  cid: "bafycid",
  short: { ja: "祝福", en: "Blessing" },
  long: { ja: "祝福の絵文字", en: "An emoji of blessing" },
};

/** コードにある絵文字の解説の通知すべて。 */
const explanationNotices: Array<[string, () => Promise<void>]> = [
  ["held", () => notify.notifyEmojiExplanationHeld({ ...explanation, reasons: ["危険語"] })],
  ["reported", () => notify.notifyEmojiExplanationReported({ ...explanation, reason: "wrongOrigin" })],
  ["regenerated", () => notify.notifyEmojiExplanationRegenerated({ ...explanation, works: [] })],
  [
    "failed",
    () =>
      notify.notifyEmojiExplanationFailed({
        uri: explanation.uri,
        name: explanation.name,
        cid: explanation.cid,
        heldAt: "2026-12-23T00:00:00.000Z",
        reason: "search failed",
        regenerating: false,
      }),
  ],
];

test("the dedicated webhook wins, and an unset one falls back to the moderation webhook", () => {
  assert.equal(
    emojiExplanationDiscordWebhookUrl({
      NAGI_EMOJI_EXPLANATION_DISCORD_WEBHOOK_URL: "https://a",
      NAGI_MODERATION_DISCORD_WEBHOOK_URL: "https://b",
    }),
    "https://a",
  );
  assert.equal(emojiExplanationDiscordWebhookUrl({ NAGI_MODERATION_DISCORD_WEBHOOK_URL: "https://b" }), "https://b");
  // 空文字（.env に `NAME=` だけ書いた状態）も未設定と同じに扱う。
  assert.equal(
    emojiExplanationDiscordWebhookUrl({
      NAGI_EMOJI_EXPLANATION_DISCORD_WEBHOOK_URL: "",
      NAGI_MODERATION_DISCORD_WEBHOOK_URL: "https://b",
    }),
    "https://b",
  );
  assert.equal(emojiExplanationDiscordWebhookUrl({}), "");
});

for (const [kind, send] of explanationNotices) {
  test(`${kind} explanation notices go to discord_bot with the explanation subject first`, async () => {
    const sent = await capture(botUp, send);
    assert.deepEqual(urls(sent), [BOT_URL]);
    // discord_bot はこの欄を見て DISCORD_EMOJI_EXPLANATION_CHANNEL_ID へ出す。
    const form = sent[0].body as FormData;
    assert.ok(JSON.parse(String(form.get("explanation_subject"))).u);
    assert.equal(form.get("moderation_uri"), null);
  });

  test(`${kind} explanation notices fall back to the dedicated webhook`, async () => {
    const sent = await capture(botDown, send);
    assert.deepEqual(urls(sent), [BOT_URL, EXPLANATION_WEBHOOK]);
  });
}

test("ordinary moderation notices keep the moderation webhook", async () => {
  const sent = await capture(botDown, () =>
    notify.notifyDecision({
      decision: "reject-policy",
      collection: "com.suibari.nagi.post",
      uri: "at://did:plc:author/com.suibari.nagi.post/example",
      cid: "bafyreiexample",
      did: "did:plc:author",
      labels: [],
      category: "harassment",
      score: 0.9,
      ruleVersion: "nagi-moderation-v3",
      update: false,
      texts: ["本文"],
      imageUrls: [],
      reasons: [],
    }),
  );
  assert.deepEqual(urls(sent), [BOT_URL, MODERATION_WEBHOOK]);
  assert.equal((sent[0].body as FormData).get("explanation_subject"), null);
});

test("moderation outage alerts keep the moderation webhook", async () => {
  notify.resetModerationFailureState();
  const sent = await capture(botDown, async () => {
    for (let i = 0; i < 5; i++) await notify.recordModerationFailure(new Error("x"));
    await notify.recordModerationSuccess();
  });
  notify.resetModerationFailureState();
  assert.deepEqual(urls(sent), [BOT_URL, MODERATION_WEBHOOK, BOT_URL, MODERATION_WEBHOOK]);
});

import assert from "node:assert/strict";
import test from "node:test";

process.env.NAGI_BOT_DID ??= "did:plc:bot";
process.env.ALLOW_DEV_APPVIEW_NOTIFICATIONS = "true";
process.env.NAGI_REPORT_DISCORD_WEBHOOK_URL = "https://discord.example/reports";
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";

const { db, nagiActors, nagiPosts, nagiReactions } = await import("@bsky-affirmative-bot/database");
const { createReport, parseReportInput, takeReportSlot, reportRetryAfterMs, resetReportRateLimit } = await import(
  "../src/queries/reports.js"
);
const { buildReportPayload, fitFields, sendReport } = await import(
  "../src/services/reports/notify.js"
);

const POST = "at://did:plc:author/com.suibari.nagi.post/3kabc";
const REACTION = "at://did:plc:reactor/com.suibari.nagi.reaction/3kdef";

test("投稿と、投稿に付いたリアクションだけを通報対象として受け付ける", () => {
  assert.deepEqual(parseReportInput({ subject: { uri: POST }, reason: "spam" }), {
    uri: POST,
    reason: "spam",
    comment: "",
  });
  assert.equal(
    parseReportInput({
      subject: { uri: POST, reactor: "did:plc:reactor" },
      reason: "harassment",
    }).reactorDid,
    "did:plc:reactor",
  );
  for (const body of [
    {},
    { subject: { uri: "at://did:plc:a/com.suibari.nagi.profile/self" }, reason: "spam" },
    { subject: { uri: REACTION }, reason: "spam" },
    { subject: { uri: POST, reactor: "someone" }, reason: "spam" },
    { subject: { uri: POST }, reason: "unknown" },
    { subject: { uri: POST }, reason: "other", comment: 1 },
    { subject: { uri: POST }, reason: "other", comment: "あ".repeat(1001) },
  ])
    assert.throws(() => parseReportInput(body), { status: 400 });
});

test("コメントは前後の空白を落として受け取る", () => {
  assert.equal(
    parseReportInput({ subject: { uri: POST }, reason: "other", comment: "  ありがとう \n" })
      .comment,
    "ありがとう",
  );
});

test("1時間に10件を超える通報は断る", () => {
  resetReportRateLimit();
  const now = Date.parse("2026-11-05T00:00:00Z");
  for (let i = 0; i < 10; i++) assert.equal(takeReportSlot("did:plc:a", now + i), true);
  assert.equal(takeReportSlot("did:plc:a", now + 10), false);
  assert.equal(takeReportSlot("did:plc:b", now + 10), true);
  assert.equal(takeReportSlot("did:plc:a", now + 60 * 60_000 + 1), true);
});

test("通報の枠が空くまでの時間は、いちばん古い送信が1時間から外れるまで", () => {
  resetReportRateLimit();
  const now = Date.parse("2026-11-05T00:00:00Z");
  for (let i = 0; i < 9; i++) takeReportSlot("did:plc:a", now + i * 60_000);
  assert.equal(reportRetryAfterMs("did:plc:a", now + 9 * 60_000), 0);
  takeReportSlot("did:plc:a", now + 9 * 60_000);
  assert.equal(reportRetryAfterMs("did:plc:a", now + 30 * 60_000), 30 * 60_000);
  assert.equal(reportRetryAfterMs("did:plc:b", now), 0);
});

const notice = {
  reporterDid: "did:plc:reporter",
  reason: "botResponse" as const,
  comment: "@everyone ちょっと冷たく感じた",
  subjectType: "post" as const,
  subjectUri: POST,
  authorDid: "did:plc:bot",
  authorIsBot: true,
  content: "```そうなんだね```",
};

test("Discord への通知はメンションを鳴らさず、本文をコードブロックに閉じ込める", () => {
  const payload = buildReportPayload(notice);
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
  assert.match(payload.embeds[0].title, /botたんの投稿/);
  const body = payload.embeds[0].fields.find((field) => field.name === "本文");
  assert.ok(body?.value.startsWith("```\n"));
  assert.equal(body?.value.includes("```そうなんだね```"), false);
  assert.ok(payload.embeds[0].fields.some((field) => field.name === "コメント"));
});

test("リアクションの通報には、リアクション先の投稿を添える", () => {
  const payload = buildReportPayload({
    ...notice,
    reason: "harassment",
    subjectType: "reaction",
    subjectUri: REACTION,
    authorDid: "did:plc:reactor",
    authorIsBot: false,
    content: "💢",
    contextText: "今日はつらかった",
  });
  const names = payload.embeds[0].fields.map((field) => field.name);
  assert.ok(names.includes("絵文字"));
  assert.ok(names.includes("リアクション先の投稿"));
});

test("リアクション通報の照合と送信は投稿所有者だけに許す", async (t) => {
  const owner = "did:plc:author";
  let reactionLookups = 0;
  t.mock.method(db, "select", () => ({
    from: (table: unknown) => ({
      where: () => {
        if (table === nagiReactions) {
          reactionLookups++;
          return Promise.resolve([{ uri: REACTION, emoji: "🎉" }]);
        }
        if (table === nagiActors) return Promise.resolve([]);
        return { limit: async () => [{ did: owner, uri: POST, text: "公開投稿" }] };
      },
    }),
  }));
  const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const input = { subject: { uri: POST, reactor: "did:plc:reactor" }, reason: "spam" };
  await assert.rejects(createReport("did:plc:reader", input), { status: 404 });
  assert.equal(reactionLookups, 0);
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(await createReport(owner, input), {});
  assert.equal(reactionLookups, 1);
  assert.equal(send.mock.callCount(), 1);
});

test("Webhook が失敗したら呼び出し側へ失敗を返す", async () => {
  const originalFetch = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    sent.push(String(input));
    return new Response(null, { status: sent.length === 1 ? 204 : 500 });
  }) as typeof fetch;
  try {
    await sendReport(notice);
    await assert.rejects(sendReport(notice), /HTTP 500/);
    assert.deepEqual(sent, ["https://discord.example/reports", "https://discord.example/reports"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const SPACE = {
  id: "abcdefghjkmn",
  title: "みんなで話そう",
  url: "https://space.example/s/abcdefghjkmn",
  hostDid: "did:plc:host",
};

test("Nagi Space の Space と、その参加者を通報対象として受け付ける", () => {
  assert.deepEqual(parseReportInput({ subject: { space: SPACE }, reason: "harassment" }), {
    space: SPACE,
    reason: "harassment",
    comment: "",
  });
  assert.equal(
    parseReportInput({
      subject: { space: { ...SPACE, member: "did:plc:member" } },
      reason: "spam",
      comment: " うるさい ",
    }).comment,
    "うるさい",
  );
  for (const subject of [
    { space: { ...SPACE, id: "" } },
    { space: { ...SPACE, title: "あ".repeat(101) } },
    { space: { ...SPACE, url: "javascript:alert(1)" } },
    { space: { ...SPACE, hostDid: "host" } },
    { space: { ...SPACE, member: "someone" } },
    { space: SPACE, uri: POST },
  ])
    assert.throws(() => parseReportInput({ subject, reason: "spam" }), { status: 400 });
});

test("Space の参加者の通報は、参加者と Space を運営に伝える", () => {
  const payload = buildReportPayload({
    reporterDid: "did:plc:reporter",
    reason: "harassment",
    comment: "",
    subjectType: "spaceMember",
    subjectUri: SPACE.url,
    authorDid: "did:plc:member",
    authorIsBot: false,
    content: SPACE.title,
    contextText: `Space ${SPACE.id}（ホスト ${SPACE.hostDid}）`,
  });
  assert.equal(payload.embeds[0].title, "Nagi Space の参加者への攻撃的・いやがらせ");
  const fields = Object.fromEntries(payload.embeds[0].fields.map((f) => [f.name, f.value]));
  assert.equal(fields["参加者"], "did:plc:member");
  assert.equal(fields["URL"], SPACE.url);
  assert.match(fields["Space のタイトル"], /みんなで話そう/);
  assert.match(fields["Space"], /ホスト did:plc:host/);
});

const BOT_DRAWING = "at://did:plc:bot/com.suibari.nagi.post/3n4ud7dyhek2w-drawing";
const SOURCE = "at://did:plc:author/com.suibari.nagi.post/3n4ud7dyhek2w";
const ROOT = "at://did:plc:rootauthor/com.suibari.nagi.post/3kroot";

/** createReport が引く表ごとに返す行を決めた db.select の代役。 */
function mockReportDb(
  t: { mock: { method: typeof test.mock.method } },
  rows: { post: object; related?: object[]; actors?: object[] },
) {
  t.mock.method(db, "select", () => ({
    from: (table: unknown) => ({
      where: () => {
        if (table === nagiActors) return Promise.resolve(rows.actors ?? []);
        if (table === nagiPosts) {
          const related = Promise.resolve(rows.related ?? []);
          return Object.assign(related, { limit: async () => [rows.post] });
        }
        return Promise.resolve([]);
      },
    }),
  }));
}

/** discord_bot 経由（multipart の payload_json）でも Webhook（JSON）でも、送った本体を読む。 */
const sentPayload = (send: { mock: { calls: { arguments: unknown[] }[] } }) => {
  const body = (send.mock.calls[0].arguments[1] as RequestInit).body;
  return JSON.parse(String(body instanceof FormData ? body.get("payload_json") : body));
};
const fieldsOf = (payload: { embeds: { fields: { name: string; value: string }[] }[] }) =>
  Object.fromEntries(payload.embeds[0].fields.map((f) => [f.name, f.value]));

test("botたんの返信の通報は、対象と元ポストの Nagi URL とハンドルを送る", async (t) => {
  resetReportRateLimit();
  mockReportDb(t, {
    post: { uri: BOT_DRAWING, did: "did:plc:bot", text: "描いたよ", replyParentUri: SOURCE, replyRootUri: SOURCE },
    related: [{ uri: SOURCE, text: "猫を描いて", deletedAt: null }],
    actors: [
      { did: "did:plc:bot", handle: "bot.example" },
      { did: "did:plc:reporter", handle: "reporter.example" },
      { did: "did:plc:author", handle: "author.example" },
    ],
  });
  const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  await createReport("did:plc:reporter", { subject: { uri: BOT_DRAWING }, reason: "sensitive" });
  const payload = sentPayload(send);
  const fields = fieldsOf(payload);
  const targetUrl = "https://nagi.suibari.com/thread/did:plc:bot/3n4ud7dyhek2w-drawing";
  assert.equal(payload.embeds[0].url, targetUrl);
  assert.match(fields["URI"], new RegExp(targetUrl));
  assert.equal(fields["作者"], "@bot.example (did:plc:bot)");
  assert.equal(fields["通報者"], "@reporter.example (did:plc:reporter)");
  assert.match(fields["元ポスト（返信先）"], /https:\/\/nagi\.suibari\.com\/thread\/did:plc:author\/3n4ud7dyhek2w\n/);
  assert.match(fields["元ポスト（返信先）"], /作者: @author\.example \(did:plc:author\)/);
  assert.match(fields["元ポスト（返信先）"], /```\n猫を描いて\n```/);
  // ルートが返信先と同じなら重ねて出さない。
  assert.equal(fields["スレッドのルート"], undefined);
});

test("ルートが返信先と違えば両方を出し、消えた元ポストは印を付ける", async (t) => {
  resetReportRateLimit();
  mockReportDb(t, {
    post: { uri: POST, did: "did:plc:author", text: "返信", replyParentUri: SOURCE, replyRootUri: ROOT },
    related: [{ uri: SOURCE, text: "消した投稿", deletedAt: new Date() }],
  });
  const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  await createReport("did:plc:reporter", { subject: { uri: POST }, reason: "spam" });
  const fields = fieldsOf(sentPayload(send));
  assert.match(fields["元ポスト（返信先）"], /3n4ud7dyhek2w \(削除済み\/未取り込み\)/);
  assert.equal(fields["元ポスト（返信先）"].includes("消した投稿"), false);
  assert.match(fields["スレッドのルート"], /thread\/did:plc:rootauthor\/3kroot \(削除済み\/未取り込み\)/);
  // ハンドルが分からなければ DID だけ。
  assert.equal(fields["作者"], "did:plc:author");
});

test("返信でない投稿の通報には元ポストの欄を付けない", async (t) => {
  resetReportRateLimit();
  mockReportDb(t, { post: { uri: POST, did: "did:plc:author", text: "単独", replyParentUri: null, replyRootUri: null } });
  const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  await createReport("did:plc:reporter", { subject: { uri: POST }, reason: "spam" });
  const fields = fieldsOf(sentPayload(send));
  assert.equal(fields["元ポスト（返信先）"], undefined);
  assert.equal(fields["スレッドのルート"], undefined);
});

test("リアクションの通報は、リアクション先の投稿の URL も出す", () => {
  const payload = buildReportPayload({
    ...notice,
    reason: "harassment",
    subjectType: "reaction",
    subjectUri: REACTION,
    authorDid: "did:plc:reactor",
    authorIsBot: false,
    content: "💢",
    contextText: "今日はつらかった",
    contextUri: POST,
  });
  const fields = fieldsOf(payload);
  assert.equal(payload.embeds[0].url, "https://nagi.suibari.com/thread/did:plc:author/3kabc");
  assert.match(fields["リアクション先の投稿"], /^https:\/\/nagi\.suibari\.com\/thread\/did:plc:author\/3kabc\n```/);
});

test("Discord の上限（フィールド1024字・embed 全体）に収める", () => {
  const long = "あ".repeat(3000);
  const payload = buildReportPayload({
    ...notice,
    content: long,
    comment: long,
    contextText: long,
    contextUri: POST,
    emojiAuthorDids: Array.from({ length: 80 }, (_, i) => `did:plc:${"x".repeat(20)}${i}`),
    parent: { uri: SOURCE, text: long },
    root: { uri: ROOT, text: long },
  });
  const embed = payload.embeds[0];
  for (const f of embed.fields) assert.ok(f.value.length <= 1024, f.name);
  const total = embed.title.length + embed.fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
  assert.ok(total <= 5400, `total ${total}`);
  // 縮めても本文のコードブロックは閉じている。
  assert.ok(fieldsOf(payload)["本文"].endsWith("…\n```"));
  // 予算に収まる通知は縮めない。
  const short = fitFields("t", [{ name: "a", value: "b", inline: false }]);
  assert.deepEqual(short, [{ name: "a", value: "b", inline: false }]);
});

const EMOJI_COMMENT = "at://did:plc:writer/com.suibari.nagi.emojiExplanationComment/3kcom";

test("えもじずかんのコメントを通報対象として受け付け、ほかの種類と同時には受け付けない", () => {
  assert.deepEqual(
    parseReportInput({ subject: { emojiComment: EMOJI_COMMENT }, reason: "harassment", comment: " ひどい " }),
    { emojiComment: EMOJI_COMMENT, reason: "harassment", comment: "ひどい" },
  );
  assert.throws(
    () => parseReportInput({ subject: { emojiComment: POST }, reason: "spam" }),
    /emoji comment URI/,
  );
  assert.throws(
    () => parseReportInput({ subject: { emojiComment: EMOJI_COMMENT, uri: POST }, reason: "spam" }),
    /one of/,
  );
});

test("えもじずかんのコメントの通報は、本文とコメント先の絵文字を運営に伝える", () => {
  const payload = buildReportPayload({
    reporterDid: "did:plc:reporter",
    reason: "harassment",
    comment: "",
    subjectType: "emojiComment",
    subjectUri: EMOJI_COMMENT,
    authorDid: "did:plc:writer",
    authorIsBot: false,
    content: "ひどいコメント",
    contextText: ":neko:",
    contextUri: "at://did:plc:maker/blue.moji.collection.item/neko",
    action: { t: "emoji_comment", u: EMOJI_COMMENT },
  });
  assert.match(payload.embeds[0].title, /えもじずかんのコメント/);
  const names = payload.embeds[0].fields.map((field) => field.name);
  assert.ok(names.includes("本文"));
  assert.ok(names.includes("コメント先の絵文字"));
  assert.equal(names.includes("リアクション先の投稿"), false);
});
